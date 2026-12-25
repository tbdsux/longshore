# From the repo root: docker build -f examples/fastapi/Dockerfile .
FROM python:3.14-slim
RUN pip install --no-cache-dir uv
WORKDIR /app/examples/fastapi
COPY python/pyproject.toml python/README.md python/LICENSE /app/python/
COPY python/longshore_py /app/python/longshore_py
COPY examples/fastapi/pyproject.toml examples/fastapi/uv.lock examples/fastapi/app.py ./
RUN uv sync --frozen --no-editable --no-cache
USER nobody
ENV PATH=/app/examples/fastapi/.venv/bin:$PATH
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port ${PORT:-8080}"]
