// What the bot must remember across restarts, written atomically.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { newMemory } from './decide.ts';
import type { Memory } from './decide.ts';

export interface State {
  orderSeq: number; // the <n> of the last client_order_id
  stopOrderId: string; // the resting venue stop, or ''
  memory: Memory;
}

export interface StateStore {
  load(): State;
  save(state: State): void;
}

export const freshState = (): State => ({ orderSeq: 0, stopOrderId: '', memory: newMemory() });

export class FileStore implements StateStore {
  #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  /** A damaged file stops the bot: guessing would forget a cooldown or a daily brake. */
  load(): State {
    if (!existsSync(this.#path)) return freshState();
    const saved = JSON.parse(readFileSync(this.#path, 'utf8'));
    return { ...freshState(), ...saved, memory: { ...newMemory(), ...saved.memory } };
  }

  save(state: State): void {
    mkdirSync(dirname(this.#path), { recursive: true });
    writeFileSync(`${this.#path}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${this.#path}.tmp`, this.#path);
  }
}

export class MemoryStore implements StateStore {
  state = freshState();
  load(): State {
    return structuredClone(this.state);
  }
  save(state: State): void {
    this.state = structuredClone(state);
  }
}
