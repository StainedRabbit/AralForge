FROM postgres:17-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends age ca-certificates python3-boto3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY backup.py /app/backup.py
USER postgres
ENTRYPOINT ["python3", "/app/backup.py"]
