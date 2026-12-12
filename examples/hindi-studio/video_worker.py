"""Use the local, installed Lite model only for the lifetime of a video call."""

from openspline_server import native, worker


class LaptopEngine(worker.GPUEngine):
    def __init__(self, settings, world_size):
        super().__init__(settings, world_size)
        if settings["quality"] == "low":
            self.inf.infer_params.update(height=352, width=352)


worker.GPUEngine = LaptopEngine

if __name__ == "__main__":
    native.main()
