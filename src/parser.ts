import path from 'path';
import { fileURLToPath } from 'url';
import $RefParser, {
  dereferenceInternal,
  getJsonSchemaRefParserDefaultOptions,
} from '@apidevtools/json-schema-ref-parser';

import type { ParserOptions as $RefParserOptions } from '@apidevtools/json-schema-ref-parser';
import type { AsyncAPIObject, Options as BundlerOptions } from './spec-types';

const V3_EXCLUDED_REF_PATTERNS = [
  /#\/channels\/.*\/servers/,
  /#\/operations\/.*\/channel/,
  /#\/operations\/.*\/messages/,
  /#\/operations\/.*\/reply\/channel/,
  /#\/operations\/.*\/reply\/messages/,
  /#\/components\/channels\/.*\/servers/,
  /#\/components\/operations\/.*\/channel/,
  /#\/components\/operations\/.*\/messages/,
  /#\/components\/operations\/.*\/reply\/channel/,
  /#\/components\/operations\/.*\/reply\/messages/,
];

const PREFERRED_ROOT_KEYS = ['servers', 'channels', 'operations', 'components'];

function isV3ExcludedRefPath(pointerPath: string): boolean {
  return V3_EXCLUDED_REF_PATTERNS.some((pattern) => pattern.test(pointerPath));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isHttpUrl(value: string): boolean {
  return (/^https?:\/\//i).test(value);
}

function normalizeFileKey(filePath: string): string {
  if (isHttpUrl(filePath)) {
    return filePath;
  }
  const localPath = filePath.toLowerCase().startsWith('file://')
    ? fileURLToPath(filePath)
    : filePath;
  const normalized = path.resolve(localPath).replace(/\\/g, '/');
  return (/^[a-zA-Z]:\//).test(normalized)
    ? `${normalized[0].toLowerCase()}${normalized.slice(1)}`
    : normalized;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function resolveRefTargetKey(
  originFile: string,
  ref: string
): { fileKey: string; fragment: string } | null {
  if (isHttpUrl(ref) || isHttpUrl(originFile)) {
    try {
      const resolvedUrl = new URL(ref, originFile);
      const fragment = resolvedUrl.hash;
      resolvedUrl.hash = '';
      return { fileKey: resolvedUrl.href, fragment };
    } catch {
      return null;
    }
  }

  const hashIndex = ref.indexOf('#');
  const rawFilePart = hashIndex >= 0 ? ref.slice(0, hashIndex) : ref;
  const fragment = hashIndex >= 0 ? ref.slice(hashIndex) : '';
  const filePart = rawFilePart ? safeDecode(rawFilePart) : '';
  const originPath = originFile.toLowerCase().startsWith('file://')
    ? fileURLToPath(originFile)
    : originFile;
  const baseDir = originPath.endsWith('/') || originPath.endsWith('\\')
    ? originPath
    : path.dirname(originPath);
  const resolvedPath = filePart ? path.resolve(baseDir, filePart) : originPath;
  return { fileKey: normalizeFileKey(resolvedPath), fragment };
}

function followJsonPointer(root: unknown, fragment: string): unknown {
  if (!fragment || fragment === '#') {
    return root;
  }
  if (!fragment.startsWith('#/')) {
    return undefined;
  }
  const segments = fragment
    .slice(2)
    .split('/')
    .map((s) => safeDecode(s).replace(/~1/g, '/').replace(/~0/g, '~'));

  let current: unknown = root;
  for (const segment of segments) {
    if (!isObject(current)) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current.at(idx);
    } else if (Object.prototype.hasOwnProperty.call(current, segment)) {
      current = Object.getOwnPropertyDescriptor(current, segment)?.value;
    } else {
      return undefined;
    }
  }
  return current;
}

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function recordRefOrigins(
  node: unknown,
  originFile: string,
  origins: WeakMap<object, string>,
  visited: Set<object>
): void {
  if (!isObject(node) || visited.has(node)) {
    return;
  }
  visited.add(node);
  if (typeof node.$ref === 'string' && !origins.has(node)) {
    origins.set(node, originFile);
  }
  for (const [, value] of Object.entries(node)) {
    recordRefOrigins(value, originFile, origins, visited);
  }
}

function buildRefOriginMap(parser: $RefParser): {
  origins: WeakMap<object, string>;
  files: Map<string, unknown>;
} {
  const origins = new WeakMap<object, string>();
  const files = new Map<string, unknown>();
  const visited = new Set<object>();

  for (const [filePath, fileRoot] of Object.entries(parser.$refs.values())) {
    files.set(normalizeFileKey(filePath), fileRoot);
    recordRefOrigins(fileRoot, filePath, origins, visited);
  }
  return { origins, files };
}

function indexInternalTargets(
  node: unknown,
  pointer: string,
  pointerByTarget: Map<object, string>,
  visited: Set<object>
): void {
  if (!isObject(node) || visited.has(node) || isV3ExcludedRefPath(pointer)) {
    return;
  }
  visited.add(node);
  if (pointer !== '#' && !pointerByTarget.has(node)) {
    pointerByTarget.set(node, pointer);
  }
  const entries = Object.entries(node);
  const ordered = pointer === '#'
    ? [
      ...PREFERRED_ROOT_KEYS.flatMap((key) =>
        entries.filter(([k]) => k === key)
      ),
      ...entries.filter(([k]) => !PREFERRED_ROOT_KEYS.includes(k)),
    ]
    : entries;

  for (const [key, value] of ordered) {
    indexInternalTargets(
      value,
      `${pointer}/${escapePointerSegment(key)}`,
      pointerByTarget,
      visited
    );
  }
}

function resolveInternalPointerForRef(
  node: Record<string, unknown>,
  origins: WeakMap<object, string>,
  files: Map<string, unknown>,
  pointerByTarget: Map<object, string>
): string | undefined {
  if (typeof node.$ref !== 'string' || node.$ref.startsWith('#')) {
    return undefined;
  }
  const originFile = origins.get(node);
  if (!originFile) {
    return undefined;
  }
  const resolved = resolveRefTargetKey(originFile, node.$ref);
  if (!resolved) {
    return undefined;
  }
  const targetFile = files.get(resolved.fileKey);
  if (targetFile === undefined) {
    return undefined;
  }
  const targetObj = followJsonPointer(targetFile, resolved.fragment);
  return isObject(targetObj) ? pointerByTarget.get(targetObj) : undefined;
}

function rewriteExcludedRefs(
  node: unknown,
  pointer: string,
  origins: WeakMap<object, string>,
  files: Map<string, unknown>,
  pointerByTarget: Map<object, string>,
  visited: Set<object>
): void {
  if (!isObject(node) || visited.has(node)) {
    return;
  }
  visited.add(node);

  if (isV3ExcludedRefPath(pointer) && typeof node.$ref === 'string') {
    const internalPointer = resolveInternalPointerForRef(
      node,
      origins,
      files,
      pointerByTarget
    );
    if (internalPointer) {
      node.$ref = internalPointer;
    }
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    rewriteExcludedRefs(
      value,
      `${pointer}/${escapePointerSegment(key)}`,
      origins,
      files,
      pointerByTarget,
      visited
    );
  }
}

/**
 * Function fully dereferences the provided AsyncAPI Document.
 * @param {Object[]} JSONSchema
 * @param {number} specVersion
 * @param {Object} options
 * @private
 */
export async function parse(
  JSONSchema: AsyncAPIObject,
  specVersion: number,
  options: BundlerOptions = {}
) {
  const RefParserOptions: $RefParserOptions = {
    dereference: {
      circular: false,
      excludedPathMatcher: (refPath: string): any => {
        return specVersion === 3 ? isV3ExcludedRefPath(refPath) : undefined;
      },
      onDereference: (refPath: string, value: AsyncAPIObject) => {
        if (options.xOrigin === true) {
          value['x-origin'] = refPath;
        }
      },
    },
  };

  if (specVersion !== 2 && specVersion !== 3) {
    console.error(
      `There is no support for AsyncAPI Specification v${specVersion}.`
    );
  }

  if (specVersion === 3) {
    const parser = new $RefParser();
    await parser.resolve(JSONSchema, RefParserOptions);
    const { origins, files } = buildRefOriginMap(parser);
    const defaults = getJsonSchemaRefParserDefaultOptions();
    const mergedOptions = {
      ...defaults,
      ...RefParserOptions,
      dereference: {
        ...defaults.dereference,
        ...RefParserOptions.dereference,
      },
    };
    dereferenceInternal(parser, mergedOptions);
    const dereferenced = parser.schema as AsyncAPIObject;
    const pointerByTarget = new Map<object, string>();
    indexInternalTargets(dereferenced, '#', pointerByTarget, new Set<object>());
    rewriteExcludedRefs(
      dereferenced,
      '#',
      origins,
      files,
      pointerByTarget,
      new Set<object>()
    );
    return dereferenced;
  }

  return await $RefParser.dereference(JSONSchema, RefParserOptions) as AsyncAPIObject;
}
