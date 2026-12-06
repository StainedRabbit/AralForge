"""Create, encrypt and retain logical database backups on Railway Hobby."""

import os
import re
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError


DATABASE_PREFIX = 'database/'
BACKUP_KEY = re.compile(r'database/\d{8}T\d{6}Z-[0-9a-f]{32}\.dump\.age')
PRIVATE_HOST = re.compile(r'[a-z0-9][a-z0-9-]*\.railway\.internal')
RETENTION_DAYS = 14


def database_environment():
    connection = {name: os.environ[name] for name in ('PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD')}
    if not PRIVATE_HOST.fullmatch(connection['PGHOST']):
        raise ValueError('PGHOST must be a single Railway private hostname.')
    if any(not value.strip() for value in connection.values()):
        raise ValueError('The PostgreSQL connection configuration is incomplete.')
    return {
        **connection,
        'PGSSLMODE': 'require',
        'PGCONNECT_TIMEOUT': '10',
        'PATH': os.environ.get('PATH', os.defpath),
    }


def storage_client():
    endpoint = urlsplit(os.environ['BACKUP_S3_ENDPOINT'])
    if endpoint.scheme != 'https' or not endpoint.hostname or endpoint.username or endpoint.password:
        raise ValueError('BACKUP_S3_ENDPOINT must be an authenticated-by-key HTTPS storage endpoint.')
    if endpoint.path not in ('', '/') or endpoint.query or endpoint.fragment:
        raise ValueError('BACKUP_S3_ENDPOINT must be the base endpoint.')
    return boto3.client(
        's3',
        endpoint_url=endpoint.geturl(),
        region_name=os.environ['BACKUP_S3_REGION'],
        aws_access_key_id=os.environ['BACKUP_S3_ACCESS_KEY_ID'],
        aws_secret_access_key=os.environ['BACKUP_S3_SECRET_ACCESS_KEY'],
        config=Config(
            connect_timeout=10,
            read_timeout=45,
            retries={'max_attempts': 3, 'mode': 'standard'},
            s3={'addressing_style': 'virtual'},
        ),
    )


def expired_keys(objects, uploaded_key, now):
    managed = {
        item['Key']: item['LastModified']
        for item in objects if BACKUP_KEY.fullmatch(item['Key'])
    }
    if uploaded_key not in managed:
        return []
    newest = set(sorted(managed, key=managed.get, reverse=True)[:2])
    cutoff = now - timedelta(days=RETENTION_DAYS)
    return [
        key for key, modified in managed.items()
        if modified < cutoff and key != uploaded_key and key not in newest
    ]


def run(command, *, env=None):
    subprocess.run(
        command, env=env, check=True, timeout=1800,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def backup():
    database_env = database_environment()
    recipient = os.environ['BACKUP_AGE_RECIPIENT']
    if not recipient.startswith('age1'):
        raise ValueError('BACKUP_AGE_RECIPIENT must be an age public recipient.')
    bucket = os.environ['BACKUP_S3_BUCKET']
    if not bucket:
        raise ValueError('BACKUP_S3_BUCKET must name the dedicated backup bucket.')
    client = storage_client()
    now = datetime.now(UTC)
    key = f'{DATABASE_PREFIX}{now:%Y%m%dT%H%M%SZ}-{uuid4().hex}.dump.age'

    with TemporaryDirectory(prefix='aralforge-db-backup-') as directory:
        dump = Path(directory) / 'database.dump'
        encrypted = Path(directory) / 'database.dump.age'
        run(
            ['pg_dump', '--format=custom', '--no-owner', '--no-acl', '--no-password', '--file', str(dump)],
            env=database_env,
        )
        run(['pg_restore', '--list', str(dump)])
        run(['age', '--recipient', recipient, '--output', str(encrypted), str(dump)])
        dump.unlink()
        client.upload_file(str(encrypted), bucket, key)
        if client.head_object(Bucket=bucket, Key=key)['ContentLength'] != encrypted.stat().st_size:
            raise RuntimeError('The encrypted object size did not match the upload.')

    print(f'ARALFORGE_DATABASE_BACKUP_UPLOADED {key}', flush=True)
    objects = (
        item
        for page in client.get_paginator('list_objects_v2').paginate(Bucket=bucket, Prefix=DATABASE_PREFIX)
        for item in page.get('Contents', [])
    )
    for old_key in expired_keys(objects, key, now):
        client.delete_object(Bucket=bucket, Key=old_key)
    print('ARALFORGE_DATABASE_BACKUP_PASSED', flush=True)


if __name__ == '__main__':
    try:
        backup()
    except KeyError as error:
        sys.exit(f'Missing backup setting: {error.args[0]}')
    except (ValueError, RuntimeError) as error:
        sys.exit(str(error))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        sys.exit(f'Backup command failed or timed out: {Path(error.cmd[0]).name}')
    except (BotoCoreError, ClientError, OSError) as error:
        sys.exit(f'Backup storage or file operation failed: {type(error).__name__}')
