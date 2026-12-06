import unittest
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from backup import database_environment, expired_keys


class BackupSafetyTests(unittest.TestCase):
    def test_dump_requires_private_host_and_tls(self):
        with patch.dict('os.environ', {
            'PGHOST': 'postgres.railway.internal', 'PGPORT': '5432',
            'PGDATABASE': 'railway', 'PGUSER': 'postgres', 'PGPASSWORD': 'test',
            'PGSSLMODE': 'disable', 'PGHOSTADDR': '203.0.113.1',
        }):
            self.assertEqual(database_environment()['PGSSLMODE'], 'require')
            self.assertNotIn('PGHOSTADDR', database_environment())
        with patch.dict('os.environ', {
            'PGHOST': 'outside.example,postgres.railway.internal', 'PGPORT': '5432',
            'PGDATABASE': 'railway', 'PGUSER': 'postgres', 'PGPASSWORD': 'test',
        }):
            with self.assertRaises(ValueError):
                database_environment()

    def test_retention_keeps_latest_two_and_unmanaged_objects(self):
        now = datetime(2026, 12, 5, tzinfo=UTC)
        names = [f'database/20261205T000000Z-{index:032x}.dump.age' for index in range(3)]
        objects = [
            {'Key': name, 'LastModified': now - timedelta(days=20 * index)}
            for index, name in enumerate(names)
        ]
        objects.append({'Key': 'database/manual.dump.age', 'LastModified': now - timedelta(days=60)})
        self.assertEqual(expired_keys(objects, names[0], now), [names[2]])
        self.assertEqual(expired_keys(objects[1:], names[0], now), [])
