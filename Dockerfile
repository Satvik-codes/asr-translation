# Two stages: build the frontend with Node, then run it from the Python image
# alongside the API. One service, one origin - which keeps video Range requests
# and the SSE progress stream free of CORS handling.

FROM node:20-slim AS frontend
WORKDIR /build

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci

COPY frontend/ ./
RUN npm run build


FROM python:3.12-slim
WORKDIR /app

# ffmpeg does every audio and video operation in the pipeline: extraction,
# tempo fitting and the final mux. libsndfile backs soundfile.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

# Only the core requirements. torch/demucs/transformers are deliberately absent:
# they add gigabytes, and the default separation backend does not use them.
COPY backend/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY backend/app ./app
COPY --from=frontend /build/dist ./static

ENV PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    FRONTEND_DIR=/app/static

# Matches the mount point in render.yaml. Without a disk mounted here every
# job and rendered video is lost on redeploy.
RUN mkdir -p /data/jobs

EXPOSE 8000

# Render supplies $PORT; the default keeps `docker run` working locally.
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
