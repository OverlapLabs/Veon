import { DurableObject } from 'cloudflare:workers';
import { VeonRoomCore, createWorkerHandler } from './room-core.js';

export class VeonRoomDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new VeonRoomCore(ctx.storage, env);
  }

  fetch(request) {
    return this.core.fetch(request);
  }

  alarm() {
    return this.core.alarm();
  }
}

export default createWorkerHandler();
