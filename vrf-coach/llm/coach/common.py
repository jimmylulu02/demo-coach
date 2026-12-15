"""Strict JSON, limited schema validation, and privacy checks for the coach contract."""
from __future__ import annotations

import json
import math
import re


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def load_json(text):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError('duplicate_json_key')
            result[key] = value
        return result
    def constant(_):
        raise ValueError('nonfinite_json')
    return json.loads(text, object_pairs_hook=pairs, parse_constant=constant)


SCHEMA_KEYWORDS = frozenset({'$schema', '$defs', '$ref', 'type', 'enum', 'properties', 'required',
                             'additionalProperties', 'items', 'if', 'then', 'else', 'contains', 'const'})
_CHECKED_SCHEMAS = set()


def check_schema_keywords(root):
    """Walk the whole schema, independent of any value, and fail closed on keywords outside the subset.

    Without this, a keyword the data never reaches (unselected then / else, contains or items of an
    empty array, a branch after an earlier condition fails) would be silently ignored.
    Property names under properties and the values of const / enum are data, not keywords.
    """
    key = encode(root)
    if key in _CHECKED_SCHEMAS:
        return
    def walk(node):
        if not isinstance(node, dict) or set(node) - SCHEMA_KEYWORDS:
            raise ValueError('unsupported_schema_keyword')
        if 'additionalProperties' in node and type(node['additionalProperties']) is not bool:
            raise ValueError('unsupported_schema_keyword')
        if '$ref' in node:
            ref = node['$ref']
            if (not isinstance(ref, str) or not ref.startswith('#/$defs/')
                    or ref[len('#/$defs/'):] not in root.get('$defs', {})):
                raise ValueError('unsupported_schema_keyword')
        for keyword in ('$defs', 'properties'):
            if keyword in node:
                if not isinstance(node[keyword], dict):
                    raise ValueError('unsupported_schema_keyword')
                for child in node[keyword].values():
                    walk(child)
        for keyword in ('items', 'contains', 'if', 'then', 'else'):
            if keyword in node:
                walk(node[keyword])
    walk(root)  # $ref targets all live under root['$defs'], which the walk covers.
    _CHECKED_SCHEMAS.add(key)


def check_schema(value, schema, root=None, partial=False):
    """Validate only the closed schema subset used by these two versioned artifacts.

    Fail closed on new keywords:
    the top-level call walks the whole schema first (check_schema_keywords).
    Errors deliberately do not echo potentially private field values.
    Subschemas under if / then / else are partial: they only check the keywords they declare.
    """
    if root is None:
        check_schema_keywords(schema)
        root = schema
    allowed = SCHEMA_KEYWORDS
    if set(schema) - allowed:
        raise ValueError('unsupported_schema_keyword')
    if '$ref' in schema:
        return check_schema(value, root['$defs'][schema['$ref'].split('/')[-1]], root, partial)
    predicates = {'null': lambda x: x is None, 'string': lambda x: isinstance(x, str),
                  'boolean': lambda x: type(x) is bool, 'integer': lambda x: type(x) is int,
                  'number': lambda x: type(x) in (int, float) and math.isfinite(x),
                  'object': lambda x: isinstance(x, dict), 'array': lambda x: isinstance(x, list)}
    if not partial or 'type' in schema:
        types = schema['type'] if isinstance(schema['type'], list) else [schema['type']]
        if not any(predicates[t](value) for t in types):
            raise ValueError('schema_type')
    if 'enum' in schema and value not in schema['enum']:
        raise ValueError('schema_enum')
    if 'const' in schema and (type(value) is not type(schema['const']) or value != schema['const']):
        raise ValueError('schema_const')
    if isinstance(value, dict):
        if not set(schema.get('required', []) if partial else schema['required']) <= set(value):
            raise ValueError('schema_required')
        if not partial or 'additionalProperties' in schema:
            if schema['additionalProperties'] is not False or set(value) - set(schema['properties']):
                raise ValueError('schema_extra')
        for key, item in value.items():
            if not partial or key in schema.get('properties', {}):
                check_schema(item, schema['properties'][key], root, partial)
    if isinstance(value, list):
        if not partial or 'items' in schema:
            for item in value:
                check_schema(item, schema['items'], root, partial)
        if 'contains' in schema and not any(_matches(item, schema['contains'], root) for item in value):
            raise ValueError('schema_contains')
    if 'if' in schema:
        branch = schema.get('then' if _matches(value, schema['if'], root) else 'else')
        if branch is not None:
            check_schema(value, branch, root, True)


def _matches(value, schema, root):
    try:
        check_schema(value, schema, root, True)
    except ValueError as error:
        if str(error) == 'unsupported_schema_keyword':
            raise
        return False
    return True


def scan_private(text, identities=()):
    """Defense in depth; the DTO allowlist is the primary privacy boundary."""
    lowered = text.lower()
    if re.search(r'\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b', lowered):
        raise ValueError('uuid_not_allowed')
    for identity in identities:
        for form in (identity.lower(), identity.lower().replace('-', '')):
            if any(form[j:j + 8] in lowered for j in range(len(form) - 7)):
                raise ValueError('account_fragment')
