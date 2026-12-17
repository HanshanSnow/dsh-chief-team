import { check, Invalid } from './teams.mjs';
// The launch promise belongs to the pool. One caller aborting must not cancel other callers.
function wait(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export class OnDemand {
  constructor(start, { timeout = 15000, idle = 90000 } = {}) {
    this.start = start;
    this.timeout = timeout;
    this.idle = idle;
    this.active = 0;
    this.closed = false;
  }
  launch() {
    const controller = new AbortController();
    this.starting = controller;
    const timer = setTimeout(() => controller.abort(new Invalid('专用代理启动超时')), this.timeout);
    const task = Promise.resolve()
      .then(() => this.start(controller.signal))
      .then(async (core) => {
        if (controller.signal.aborted || this.closed) {
          await core.stop();
          throw new Invalid('代理启动已取消');
        }
        this.core = core;
        return core;
      });
    this.ready = wait(task, controller.signal).finally(() => {
      clearTimeout(timer);
      this.starting = null;
      this.ready = null;
    });
    return this.ready;
  }
  async acquire(signal) {
    signal.throwIfAborted();
    check(!this.closed, '专用代理已关闭');
    clearTimeout(this.timer);
    this.active++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (--this.active === 0 && !this.closed) {
        if (this.starting) this.starting.abort();
        this.timer = setTimeout(() => {
          if (!this.active) this.retire().catch(() => {});
        }, this.idle);
        this.timer.unref?.();
      }
    };
    try {
      if (this.core && !this.core.alive()) await this.retire();
      signal.throwIfAborted();
      check(!this.closed, '专用代理已关闭');
      const core = this.core ?? (await wait(this.ready ?? this.launch(), signal));
      check(core.alive() && !this.closed, '专用代理不可用');
      return { core, release };
    } catch (e) {
      release();
      throw e;
    }
  }
  async retire() {
    const core = this.core;
    this.core = null;
    await core?.stop();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.starting?.abort();
    await this.ready?.catch(() => {});
    await this.retire();
  }
}
