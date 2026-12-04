// A render thread that ends without answering, the shape of a crash that leaves no error behind.
declare var self: Worker;

self.onmessage = () => {
  process.exit(0);
};
