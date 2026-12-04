// The client version. Raise it with every pushed change to the CPU worker, the GPU bridge or
// binary, or the browser worker. The pool serves its own copy (/api/job and every submit reply),
// so once the new code is deployed, older clients tell their owner to update. Node and browser.
export const CLIENT_VERSION = 3;

// What to run to update, for the CPU (kind 'cpu') or GPU ('gpu') client, in Docker or from a clone.
export function updateSteps(kind, docker) {
  if (docker) {
    return ['in the folder with your compose.yaml, start it again the way you started it:',
      '  in a window: Ctrl-C, wait for the prompt, then docker compose up --pull always',
      '  in the background: docker compose up -d --pull always',
      '(the data volume keeps your identity, credit and walks). On Linux the background line on the',
      "pool's Download page also installs updates every hour by itself.",
      `Built the image yourself? Pull the repository and rebuild with ${kind === 'gpu' ? 'gpu' : 'worker'}/Dockerfile instead.`];
  }
  return kind === 'gpu'
    ? ['git pull, then gpu/build.sh (Windows: gpu\\build.cmd) and node gpu/selftest.js,',
      'then start the bridge again (Ctrl-C first: it hands your herd back, so nothing is lost)']
    : ['git pull, then start the worker again (Ctrl-C first: it hands your walks back, so nothing is lost)'];
}
