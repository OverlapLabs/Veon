import { DurableObject } from 'cloudflare:workers';
import { VeonRoomCore, createWorkerHandler } from './room-core.js';

export class VeonRoomDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new VeonRoomCore(ctx, env);
  }

  fetch(request) {
    return this.core.fetch(request);
  }

  alarm() {
    return this.core.alarm();
  }

  webSocketMessage(ws, message) {
    return this.core.webSocketMessage(ws, message);
  }

  webSocketClose(ws, code, reason, wasClean) {
    return this.core.webSocketClose(ws, code, reason, wasClean);
  }

  webSocketError(ws, error) {
    return this.core.webSocketError(ws, error);
  }
}

export default createWorkerHandler();
