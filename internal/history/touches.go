package history

import (
	"context"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

type commitRange struct{ first, last string }

type touchTarget struct {
	path, commit string
	before       bool
}

type touchWalk struct {
	selection commitRange
	cancel    context.CancelFunc
	done      chan struct{}
	waiters   int
	index     *gitdiff.TouchIndex
	err       error
}

func (c *Comparisons) touchTarget(key string, ordinal int, outer commitRange) (touchTarget, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	active := c.active
	if active == nil || active.key != key {
		return touchTarget{}, ErrComparisonStale
	}
	if ordinal < 0 || ordinal >= len(active.targets) {
		return touchTarget{}, ErrRecordOrdinal
	}
	if active.selection != outer && active.selection.first != active.selection.last {
		return touchTarget{}, gitdiff.ErrHistorySelection
	}
	return active.targets[ordinal], nil
}

func (c *Comparisons) touches(ctx context.Context, session *gitdiff.History, key string, ordinal int, outer commitRange) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	target, err := c.touchTarget(key, ordinal, outer)
	if err != nil {
		return nil, err
	}
	if err := session.CheckTouchRange(outer.first, outer.last, target.commit); err != nil {
		return nil, err
	}
	index, err := c.touchIndex(ctx, session, key, outer)
	if err != nil {
		return nil, err
	}
	ids, err := index.Match(ctx, []byte(target.path), target.commit, target.before)
	if err != nil {
		return nil, err
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.active == nil || c.active.key != key {
		return nil, ErrComparisonStale
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return ids, nil
}

func (c *Comparisons) touchIndex(ctx context.Context, session *gitdiff.History, key string, outer commitRange) (*gitdiff.TouchIndex, error) {
	c.mu.Lock()
	if c.closed || c.active == nil || c.active.key != key {
		c.mu.Unlock()
		return nil, ErrComparisonStale
	}
	task := c.touch
	if task == nil || task.selection != outer {
		if task != nil {
			task.cancel()
		}
		walkContext, cancel := context.WithCancel(context.Background())
		task = &touchWalk{selection: outer, cancel: cancel, done: make(chan struct{})}
		c.touch = task
		c.touchWorkers.Add(1)
		go c.runTouchWalk(walkContext, session, task)
	}
	task.waiters++
	c.mu.Unlock()
	defer c.releaseTouchWaiter(task)

	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-task.done:
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return task.index, task.err
	}
}

func (c *Comparisons) releaseTouchWaiter(task *touchWalk) {
	c.mu.Lock()
	defer c.mu.Unlock()
	task.waiters--
	if task.waiters != 0 || c.touch != task {
		return
	}
	select {
	case <-task.done:
	default:
		c.touch = nil
		task.cancel()
	}
}

func (c *Comparisons) runTouchWalk(ctx context.Context, session *gitdiff.History, task *touchWalk) {
	defer c.touchWorkers.Done()
	defer task.cancel()
	var index *gitdiff.TouchIndex
	var err error
	// Serialize metadata walks separately from comparisons. A canceled walk
	// can finish cleaning up before the next Git process consumes its budget.
	select {
	case <-ctx.Done():
		err = ctx.Err()
	case c.touchGate <- struct{}{}:
		if err = ctx.Err(); err == nil {
			if c.walkTouches != nil {
				index, err = c.walkTouches(ctx, session, task.selection)
			} else {
				index, err = session.Touches(ctx, task.selection.first, task.selection.last)
			}
		}
		<-c.touchGate
	}
	c.mu.Lock()
	if ctx.Err() != nil {
		index, err = nil, ctx.Err()
	}
	task.index, task.err = index, err
	if c.touch == task && err != nil {
		c.touch = nil
	}
	close(task.done)
	c.mu.Unlock()
}
