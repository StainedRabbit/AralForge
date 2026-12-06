"""Inspect and compare AralForge databases during the PostgreSQL cutover."""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

import psycopg
from psycopg import sql


CRITICAL_TABLES = (
    'accounts_studentprofile',
    'accounts_user',
    'attendance_attendancerecord',
    'attendance_attendancesession',
    'django_migrations',
    'grades_gradepublication',
    'grades_periodgrade',
    'grades_publishedstudentgrade',
    'grades_studentgradeitemscore',
    'learning_modules_moduleactivityattempt',
    'subjects_schedulestudent',
)

VARCHAR_LITERAL = r"'(?:[^']|'')*'::character varying"
VARCHAR_ARRAY_TO_TEXT = re.compile(
    rf"\(ARRAY\[(?P<items>{VARCHAR_LITERAL}(?:, {VARCHAR_LITERAL})*)\]\)::text\[\]"
)


def normalize_definition(definition):
    # PostgreSQL can push a varchar[] -> text[] cast down into each literal
    # when it re-parses pg_dump's constraint or partial index definition.
    return VARCHAR_ARRAY_TO_TEXT.sub(
        lambda match: 'ARRAY[' + ', '.join(
            f'({item})::text' for item in re.findall(VARCHAR_LITERAL, match['items'])
        ) + ']',
        definition,
    )


def inventory(cursor):
    cursor.execute("""
        SELECT current_database(), current_setting('server_version_num')::integer,
               current_setting('server_encoding'), datcollate, datctype,
               current_setting('search_path'),
               pg_database_size(datname),
               (SELECT count(*) FROM pg_largeobject_metadata)
        FROM pg_database WHERE datname = current_database()
    """)
    database, version, encoding, collate, ctype, search_path, size, large_objects = (
        cursor.fetchone()
    )
    result = {
        'database': database, 'version': version, 'encoding': encoding,
        'collate': collate, 'ctype': ctype, 'search_path': search_path,
        'bytes': size, 'tls': bool(cursor.connection.pgconn.ssl_in_use),
        'large_objects': large_objects,
    }
    cursor.execute("""
        SELECT ARRAY[n.nspname, e.extname], e.extversion
        FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        ORDER BY 1
    """)
    result['extensions'] = {
        '.'.join(name): version for name, version in cursor
    }
    cursor.execute("""
        SELECT n.nspname, coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint
        FROM pg_namespace n
        LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'm')
        WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        GROUP BY n.nspname
        ORDER BY 1
    """)
    result['schema_bytes'] = dict(cursor.fetchall())
    return result


def fingerprint(cursor, table):
    # Hash sorted row content on the server and return one digest per chunk.
    cursor.execute(sql.SQL("""
        WITH hashes AS (
            SELECT sha256(convert_to(to_jsonb(row_data)::text, 'UTF8')) AS hash
            FROM {} AS row_data
        ), chunks AS (
            SELECT hash, (row_number() OVER (ORDER BY hash) - 1) / 8192 AS chunk
            FROM hashes
        )
        SELECT sha256(string_agg(hash, ''::bytea ORDER BY hash))
        FROM chunks
        GROUP BY chunk
        ORDER BY chunk
    """).format(table))
    digest = hashlib.sha256()
    for (chunk_hash,) in cursor:
        digest.update(chunk_hash)
    return digest.hexdigest()


def snapshot(cursor, schemas):
    cursor.execute(
        'SELECT nspname FROM pg_namespace WHERE nspname = ANY(%s)', (schemas,)
    )
    missing = set(schemas) - {name for (name,) in cursor}
    if missing:
        raise ValueError('Missing application schemas: ' + ', '.join(sorted(missing)))

    cursor.execute("""
        SELECT n.nspname, c.relname, c.relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s) AND c.relkind IN ('r', 'p', 'S')
        ORDER BY 1, 2
    """, (schemas,))
    relations = cursor.fetchall()
    table_counts = {}
    sequences = {}
    critical_digests = {}
    for schema, name, kind in relations:
        relation = sql.Identifier(schema, name)
        label = relation.as_string()
        if kind == 'S':
            cursor.execute(sql.SQL('SELECT last_value, is_called FROM {}').format(relation))
            sequences[label] = list(cursor.fetchone())
        else:
            cursor.execute(sql.SQL('SELECT count(*) FROM ONLY {}').format(relation))
            table_counts[label] = cursor.fetchone()[0]
            if schema == 'public' and name in CRITICAL_TABLES:
                critical_digests[name] = fingerprint(cursor, relation)

    missing = set(CRITICAL_TABLES) - critical_digests.keys()
    if missing:
        raise ValueError('Missing critical AralForge tables: ' + ', '.join(sorted(missing)))

    cursor.execute("""
        SELECT n.nspname, c.relname, co.conname,
               pg_get_constraintdef(co.oid), co.convalidated
        FROM pg_constraint co
        JOIN pg_class c ON c.oid = co.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s)
    """, (schemas,))
    constraints = {
        sql.Identifier(schema, table, name).as_string(): [normalize_definition(definition), valid]
        for schema, table, name, definition, valid in cursor
    }
    cursor.execute("""
        SELECT n.nspname, c.relname, pg_get_indexdef(c.oid), i.indisvalid
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s)
    """, (schemas,))
    indexes = {
        sql.Identifier(schema, name).as_string(): [normalize_definition(definition), valid]
        for schema, name, definition, valid in cursor
    }
    invalid_indexes = [name for name, (_, valid) in indexes.items() if not valid]
    if invalid_indexes:
        raise ValueError('Invalid application indexes: ' + ', '.join(sorted(invalid_indexes)))
    return {
        'table_counts': table_counts,
        'sequences': sequences,
        'critical_digests': critical_digests,
        'constraints': constraints,
        'indexes': indexes,
    }


def compare(source, target):
    differences = []
    for section in sorted(source.keys() | target.keys()):
        if section not in source or section not in target:
            differences.append(f'{section}: section missing on one side')
            continue
        old = source[section]
        new = target[section]
        for name in sorted(old.keys() | new.keys()):
            if old.get(name) != new.get(name):
                differences.append(f'{section}: {name}')
    return differences


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for command in ('inventory', 'snapshot'):
        subcommand = commands.add_parser(command)
        subcommand.add_argument('--service', required=True, help='libpq service name')
        if command == 'snapshot':
            subcommand.add_argument(
                '--schema', action='append', help='repeat to include app schemas besides public'
            )
    comparison = commands.add_parser('compare')
    comparison.add_argument('source', type=Path)
    comparison.add_argument('target', type=Path)
    args = parser.parse_args()

    try:
        if args.command == 'compare':
            source = json.loads(args.source.read_text(encoding='utf-8'))
            target = json.loads(args.target.read_text(encoding='utf-8'))
            sections = {'table_counts', 'sequences', 'critical_digests', 'constraints', 'indexes'}
            for report in (source, target):
                if not isinstance(report, dict) or report.keys() != sections or any(
                    not isinstance(section, dict) for section in report.values()
                ) or report['critical_digests'].keys() != set(CRITICAL_TABLES):
                    raise ValueError('Expected a complete AralForge snapshot report.')
            differences = compare(source, target)
            if differences:
                print('Snapshot differences:', *differences, sep='\n', file=sys.stderr)
                return 1
            print('AralForge snapshots match.')
            return 0

        with psycopg.connect(
            service=args.service,
            connect_timeout=10,
            application_name='aralforge-migration-check',
        ) as conn:
            with conn.cursor() as cursor:
                cursor.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
                if args.command == 'inventory':
                    result = inventory(cursor)
                else:
                    cursor.execute("SET LOCAL search_path TO pg_catalog")
                    cursor.execute("SET LOCAL TIME ZONE 'UTC'")
                    result = snapshot(cursor, sorted({'public', *(args.schema or [])}))
        print(json.dumps(result, indent=2, sort_keys=True, ensure_ascii=True))
        return 0
    except (OSError, ValueError) as error:
        print(f'Migration check failed: {error}', file=sys.stderr)
        return 2
    except psycopg.Error as error:
        # Connection errors can include details from the production environment.
        print(
            f'PostgreSQL migration check failed ({type(error).__name__}'
            f', SQLSTATE {error.sqlstate or "unavailable"}). Check the libpq service and database access.',
            file=sys.stderr,
        )
        return 2


if __name__ == '__main__':
    sys.exit(main())
