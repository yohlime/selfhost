# Pinned Debian bookworm Python 3.12.16 slim image (OCI index digest verified
# against Docker Hub / Docker Registry on 2026-12-21).
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/tmp

WORKDIR /app

# Exact, hash-verified runtime dependencies only.
COPY requirements.txt /app/requirements.txt
RUN python -m pip install --no-cache-dir --no-deps --only-binary=:all: \
        --require-hashes -r /app/requirements.txt \
    && rm -f /app/requirements.txt

COPY app.py /app/app.py

# Runtime user is numeric 1000:1000 (matches the selfhost host user and is
# non-root; the image has no writable application files).
USER 1000:1000

CMD ["gunicorn", \
     "--bind=0.0.0.0:8080", \
     "--workers=1", \
     "--worker-class=sync", \
     "--timeout=25", \
     "--graceful-timeout=10", \
     "--access-logfile=-", \
     "--error-logfile=-", \
     "--log-level=warning", \
     "app:application"]
