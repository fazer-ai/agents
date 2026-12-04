// A render thread that fails outside the renderer: the error escapes to the host as a worker error.
declare var self: Worker;

self.onmessage = () => {
  throw new Error("render thread blew up");
};
