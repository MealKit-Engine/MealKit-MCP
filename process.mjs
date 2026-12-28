// Other programs run for a tool call: with how far they are, and ended with everything they started when the call is cancelled.
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The call that is being answered: { signal, progress(fraction or undefined, message) }. Nothing outside one, and in uncancellable
const calls = new AsyncLocalStorage();
export const duringCall = (call, run) => calls.run(call, run);
export const currentCall = () => calls.getStore();
// For what changes the project: ending it halfway would leave half a change
export const uncancellable = (run) => calls.run({ progress: calls.getStore()?.progress }, run);

export function throwIfCancelled() {
  if (currentCall()?.signal?.aborted) throw new Error('cancelled');
}

// Progress for one call. MCP wants numbers that only grow, so what a program says goes between the marks of a clock that ticks by itself:
// a client that ends silent calls sees that this one is alive
export const beat = { every: 5000 };
export function progressOf(send) {
  let last = 0, total, message = 'running';
  const started = Date.now();
  const say = (value, text) => {
    last = value > last ? value : last + 0.001;
    send({ progress: Math.round(last * 1000) / 1000, ...(total ? { total } : {}), message: text });
  };
  const clock = setInterval(() => say(0, `${message}, ${Math.round((Date.now() - started) / 1000)} s`), beat.every);
  clock.unref();
  return {
    progress(fraction, text) { // fraction: 0 to 1, or undefined when nobody knows
      if (text) message = text;
      if (fraction !== undefined) total = 100;
      say(fraction === undefined ? 0 : Math.min(fraction, 1) * 99, message); // the answer itself is the rest
    },
    end: () => clearInterval(clock),
  };
}

// "MKJOB progress <bytes> <all bytes> <per mille> <what>" of the suite (MkKit Jobs.h), "[12/345] ..." of ninja
function readProgress(line, say) {
  const job = /^MKJOB progress \d+ \d+ (-?\d+) (.*)/.exec(line);
  if (job) say?.(Number(job[1]) < 0 ? undefined : Number(job[1]) / 1000, job[2]);
  const step = job ? null : /^\[(\d+)\/(\d+)\] /.exec(line);
  if (step) say?.(Number(step[1]) / Number(step[2]), `step ${step[1]} of ${step[2]}`);
  return line.startsWith('MKJOB ');
}

function endAll(child, signal) {
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
  else try { process.kill(-child.pid, signal); } catch { /* it has ended */ }
}

export const patience = 4000; // ms a program gets to end by itself
const mostOutput = 16 * 1024 * 1024; // of each stream, the end of it

// Runs a program to its end: { code, output }, stdout before stderr. job: it is one that watches MKKIT_JOB and ends what it started itself
export function runProgram(file, args, { cwd, timeout, job = false } = {}) {
  const call = currentCall();
  if (call?.signal?.aborted) return Promise.reject(new Error('cancelled'));
  return new Promise((done, fail) => {
    const stop = job ? join(tmpdir(), `mkmcp-stop-${randomBytes(8).toString('hex')}`) : '';
    // A process group of its own, so that what it starts can be ended with it
    const child = spawn(file, args, {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
      env: job ? { ...process.env, MKKIT_JOB: stop } : process.env,
    });
    const texts = [child.stdout, child.stderr].map((stream) => {
      const text = { all: '', rest: '' };
      stream.setEncoding('utf8');
      const add = (line, end) => {
        if (!readProgress(line, call?.progress)) text.all += line + end;
        if (text.all.length > mostOutput * 1.5) text.all = text.all.slice(-mostOutput);
      };
      stream.on('data', (chunk) => {
        const lines = (text.rest + chunk).split('\n');
        text.rest = lines.pop();
        for (const line of lines) add(line, '\n');
      });
      stream.on('end', () => { if (text.rest) add(text.rest, ''); });
      return text;
    });
    const output = () => texts.map((t) => t.all).join('').trim();
    let why = '', later;
    const end = (reason) => {
      if (why) return;
      why = reason;
      if (job) writeFileSync(stop, '');
      else endAll(child, 'SIGTERM');
      later = setTimeout(() => endAll(child, 'SIGKILL'), patience);
    };
    const cancel = () => end('cancelled');
    call?.signal?.addEventListener('abort', cancel);
    const limit = timeout && setTimeout(() => end('timed out'), timeout);
    const tidy = () => {
      clearTimeout(limit);
      clearTimeout(later);
      call?.signal?.removeEventListener('abort', cancel);
      if (job) rmSync(stop, { force: true });
    };
    child.on('error', (e) => {
      tidy();
      fail(new Error(`${file}: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      tidy();
      if (why) return fail(new Error(`${file}: ${why}\n${output()}`.trim()));
      if (code === null) return fail(new Error(`${file}: ended by ${signal}\n${output()}`.trim()));
      done({ code, output: output() });
    });
  });
}
