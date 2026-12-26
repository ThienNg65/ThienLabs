import { parentPort } from 'node:worker_threads';
import { runControllerTick } from './controller.js';

interface WorkerRequest {
  id: number;
  type: 'tick' | 'refresh';
  rootDir: string;
  lsAddress?: string;
  csrfToken?: string;
  projectId?: string;
  selfConversationId?: string;
}

let queue: Promise<void> = Promise.resolve();

if (parentPort) {
  parentPort.on('message', (msg: WorkerRequest) => {
    queue = queue.then(async () => {
      try {
        const result = await runControllerTick({
          rootDir: msg.rootDir,
          refreshBoardOnly: msg.type === 'refresh',
          lsAddress: msg.lsAddress,
          csrfToken: msg.csrfToken,
          projectId: msg.projectId,
          selfConversationId: msg.selfConversationId,
        });
        parentPort?.postMessage({ id: msg.id, ok: true, result });
      } catch (err) {
        parentPort?.postMessage({
          id: msg.id,
          ok: false,
          error: {
            message: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined,
          },
        });
      }
    });
  });
}
