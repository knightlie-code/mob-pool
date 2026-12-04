// Effort modes for the downloadable workers (CPU: worker/cli.js, GPU: gpu/pool-bridge.js).
// A joey is a baby kangaroo riding in the pouch; Big Red, the red kangaroo, is the biggest.
//
//   cpuShare   share of the machine's cores to walk on
//   intensity  share of each slice a core spends walking (the rest it sleeps)
//   priority   OS priority for the worker (19 lowest .. 0 normal); other apps come first
//   gpuDuty    percent of the time each GPU computes; it rests in between

export const MODES = {
  joey: {
    name: 'Joey', tagline: 'rides along in the background; you will not notice it',
    cpuShare: 0.25, intensity: 0.5, priority: 19, gpuDuty: 25,
  },
  hopper: {
    name: 'Hopper', tagline: 'a steady all-day worker',
    cpuShare: 0.5, intensity: 1, priority: 10, gpuDuty: 60,
  },
  bigred: {
    name: 'Big Red', tagline: "every core, flat out: let's crack this",
    cpuShare: 1, intensity: 1, priority: 0, gpuDuty: 100,
  },
};

export const DEFAULT_MODE = 'hopper';

// "Big Red", "big-red" and "BIGRED" all mean bigred. Returns null for an unknown name.
export function modeKey(s) {
  const k = String(s ?? DEFAULT_MODE).toLowerCase().replace(/[^a-z]/g, '') || DEFAULT_MODE;
  return MODES[k] ? k : null;
}

export function priorityWords(p) {
  return p >= 19 ? 'lowest priority' : p > 0 ? 'below-normal priority' : 'normal priority';
}
