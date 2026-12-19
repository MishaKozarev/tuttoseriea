"""Private loopback fixture for the Web PostgreSQL consumer integration check."""
import asyncio
import socket
import sys

import uvicorn

from tuttoseriea_ai_service.main import app


async def run():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, access_log=False))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            if task.done():
                await task
                raise RuntimeError("fixture failed to start")
            await asyncio.sleep(0.01)
        print(sock.getsockname()[1], flush=True)
        await asyncio.to_thread(sys.stdin.readline)
        server.should_exit = True
        await task
        print(app.state.generator.attempts, flush=True)


if __name__ == "__main__":
    asyncio.run(run())
