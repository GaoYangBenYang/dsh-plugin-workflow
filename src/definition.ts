import path from 'node:path';
import { parseDocument } from 'yaml';
import { compileJsonSchema } from './files.js';
import { readWorkspaceFile, resolveInsideWorkspace, isDirectoryInside, normalizeRelativePath } from './files.js';
import { WorkflowError } from './errors.js';
import type {
  ArtifactGate, CommandGate, GateDef, GateType, InputDef, JsonObject, ManualGate, ModelOverride,
  RoleContents, RoleHashes, RolePaths, StageDef, ValidationIssue, ValidationResult, WorkflowDefinitionV1,
} from './types.js';
import { canonicalJson, digest, errorMessage, isPlainObject } from './util.js';

const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const INPUT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const TEMPLATE_PATTERN = /\{\{([\s\S]*?)\}\}/g;
const TOP_KEYS = new Set(['schemaVersion', 'id', 'name', 'description', 'version', 'inputs', 'stages']);
const INPUT_KEYS = new Set(['type', 'label', 'required', 'default', 'pattern']);
const STAGE_KEYS = new Set([
  'id', 'name', 'role', 'agentPreset', 'model', 'prompt', 'cwd', 'writeScope',
  'timeoutMs', 'maxAttempts', 'backoffMs', 'freshSessionOnRetry', 'gates', 'onSuccess',
]);
const MODEL_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'maxTokens']);
const GATE_KEYS: Record<GateType, Set<string>> = {
  artifact: new Set(['type', 'path', 'jsonSchema']),
  command: new Set(['type', 'command', 'cwd', 'timeoutMs']),
  manual: new Set(['type', 'label']),
};

export interface TemplateValidation {
  ok: boolean;
  variables: string[];
  unknown: string[];
}

export interface ValidateWorkflowSourceOptions {
  workspaceRoot: string;
  rawText: string | Buffer;
  fileName?: string;
  checkPreset?: (id: string) => boolean | Promise<boolean>;
  supportsModelOverride?: boolean;
}

function variableWhitelist(inputKeys: readonly string[]): Set<string> {
  return new Set(['run.id', 'attempt', ...inputKeys.map((key) => `input.${key}`)]);
}

export function validateTemplate(template: string, allowedVariables: ReadonlySet<string>): TemplateValidation {
  const variables: string[] = [];
  const unknown: string[] = [];
  const matches = [...template.matchAll(TEMPLATE_PATTERN)];
  let stripped = '';
  let cursor = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    stripped += template.slice(cursor, index);
    const variable = (match[1] ?? '').trim();
    if (!allowedVariables.has(variable)) unknown.push(variable);
    variables.push(variable);
    cursor = index + match[0].length;
  }
  stripped += template.slice(cursor);
  if (stripped.includes('{{')) {
    const at = stripped.indexOf('{{');
    unknown.push(stripped.slice(at, at + 40));
  }
  return {
    ok: unknown.length === 0,
    variables,
    unknown,
  };
}

export function renderTemplate(template: string, values: Record<string, string>): string {
  let cursor = 0;
  let output = '';
  let stripped = '';
  for (const match of template.matchAll(TEMPLATE_PATTERN)) {
    const index = match.index ?? 0;
    stripped += template.slice(cursor, index);
    output += template.slice(cursor, index);
    const variable = (match[1] ?? '').trim();
    if (!(variable in values)) {
      throw new WorkflowError('template/unknown-variable', `Unknown template variable: ${variable}`);
    }
    output += String(values[variable]);
    cursor = index + match[0].length;
  }
  stripped += template.slice(cursor);
  output += template.slice(cursor);
  if (stripped.includes('{{')) {
    throw new WorkflowError('template/unknown-variable', 'Malformed or unknown template variable');
  }
  return output;
}

function hasTemplateMarker(value: unknown): value is string {
  return typeof value === 'string' && value.includes('{{');
}

function checkUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  base: string,
  errors: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      errors.push({ code: 'schema/unknown-field', path: `${base}/${key}`, message: `Unknown field: ${key}` });
    }
  }
}

function requireString(
  value: Record<string, unknown>,
  key: string,
  base: string,
  errors: ValidationIssue[],
  { nonEmpty = true }: { nonEmpty?: boolean } = {},
): string | undefined {
  const current = base ? `${base}/${key}` : `/${key}`;
  if (!(key in value)) {
    errors.push({ code: 'schema/missing-field', path: current, message: `Missing required field: ${key}` });
    return undefined;
  }
  const found = value[key];
  if (typeof found !== 'string') {
    errors.push({ code: 'schema/type-mismatch', path: current, message: `${key} must be a string` });
    return undefined;
  }
  if (nonEmpty && found.trim().length === 0) {
    errors.push({ code: 'schema/type-mismatch', path: current, message: `${key} must not be empty` });
    return undefined;
  }
  return found;
}

function checkInteger(value: unknown, min: number, max: number, fieldPath: string, errors: ValidationIssue[]): void {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    errors.push({
      code: 'schema/type-mismatch',
      path: fieldPath,
      message: `${fieldPath.split('/').at(-1)} must be an integer between ${min} and ${max}`,
    });
  }
}

function disallowedTemplateDeep(value: unknown, base: string, errors: ValidationIssue[]): void {
  if (typeof value === 'string') {
    if (hasTemplateMarker(value)) {
      errors.push({
        code: 'template/disallowed-field',
        path: base,
        message: 'Template variables are only allowed in stage prompt and artifact path',
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => disallowedTemplateDeep(item, `${base}/${index}`, errors));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) disallowedTemplateDeep(item, `${base}/${key}`, errors);
  }
}

function validateInputs(inputs: unknown, errors: ValidationIssue[]): Record<string, InputDef> {
  if (inputs === undefined) return {};
  if (!isPlainObject(inputs)) {
    errors.push({ code: 'schema/type-mismatch', path: '/inputs', message: 'inputs must be an object' });
    return {};
  }
  const keys = Object.keys(inputs);
  if (keys.length > 32) {
    errors.push({ code: 'schema/type-mismatch', path: '/inputs', message: 'At most 32 inputs are allowed' });
  }
  const normalized: Record<string, InputDef> = {};
  for (const key of keys) {
    const base = `/inputs/${key}`;
    const def = inputs[key];
    if (!INPUT_PATTERN.test(key)) {
      errors.push({ code: 'schema/type-mismatch', path: base, message: `Invalid input id: ${key}` });
    }
    if (!isPlainObject(def)) {
      errors.push({ code: 'schema/type-mismatch', path: base, message: 'Input definition must be an object' });
      continue;
    }
    checkUnknownKeys(def, INPUT_KEYS, base, errors);
    if (def.type !== 'text') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/type`, message: 'P0 inputs must have type text' });
    }
    const label = requireString(def, 'label', base, errors);
    if (def.required !== undefined && typeof def.required !== 'boolean') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/required`, message: 'required must be boolean' });
    }
    if (def.default !== undefined && typeof def.default !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/default`, message: 'default must be a string' });
    }
    if (def.required === true && def.default !== undefined) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/default`, message: 'A required input may not declare a default' });
    }
    let pattern: RegExp | undefined;
    if (def.pattern !== undefined) {
      if (typeof def.pattern !== 'string' || def.pattern.length > 256) {
        errors.push({ code: 'schema/type-mismatch', path: `${base}/pattern`, message: 'pattern must be a string of at most 256 characters' });
      } else {
        try {
          pattern = new RegExp(def.pattern);
        } catch (error) {
          errors.push({ code: 'schema/type-mismatch', path: `${base}/pattern`, message: `Invalid regular expression: ${errorMessage(error)}` });
        }
      }
    }
    if (typeof def.default === 'string' && pattern && !pattern.test(def.default)) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/default`, message: 'default does not match pattern' });
    }
    disallowedTemplateDeep(def.label, `${base}/label`, errors);
    if (typeof def.default === 'string') disallowedTemplateDeep(def.default, `${base}/default`, errors);
    const normalizedInput: InputDef = {
      type: 'text',
      label: label ?? '',
      required: def.required === true,
    };
    if (typeof def.default === 'string') normalizedInput.default = def.default;
    if (typeof def.pattern === 'string') normalizedInput.pattern = def.pattern;
    normalized[key] = normalizedInput;
  }
  return normalized;
}

function validateGate(
  gate: unknown,
  base: string,
  stageCwd: string,
  variables: ReadonlySet<string>,
  errors: ValidationIssue[],
): GateDef | undefined {
  if (!isPlainObject(gate)) {
    errors.push({ code: 'schema/type-mismatch', path: base, message: 'Gate must be an object' });
    return undefined;
  }
  const type = gate.type;
  if (type !== 'artifact' && type !== 'command' && type !== 'manual') {
    errors.push({ code: 'schema/type-mismatch', path: `${base}/type`, message: 'Gate type must be artifact, command, or manual' });
    return undefined;
  }
  checkUnknownKeys(gate, GATE_KEYS[type], base, errors);
  if (type === 'artifact') {
    const artifactPath = requireString(gate, 'path', base, errors);
    if (artifactPath !== undefined) {
      const template = validateTemplate(artifactPath, variables);
      for (const variable of template.unknown) {
        errors.push({
          code: 'template/unknown-variable',
          path: `${base}/path`,
          message: `Unknown template variable: ${variable}`,
        });
      }
      try {
        const sample = artifactPath.replace(TEMPLATE_PATTERN, 'sample');
        normalizeRelativePath(sample, { allowDot: false });
      } catch (error) {
        errors.push({ code: 'path/outside-workspace', path: `${base}/path`, message: errorMessage(error) });
      }
    }
    const normalized: ArtifactGate = { type, path: artifactPath ?? '' };
    if (gate.jsonSchema !== undefined) {
      if (!isPlainObject(gate.jsonSchema)) {
        errors.push({ code: 'schema/type-mismatch', path: `${base}/jsonSchema`, message: 'jsonSchema must be an object' });
      } else {
        try {
          compileJsonSchema(gate.jsonSchema);
          normalized.jsonSchema = gate.jsonSchema as unknown as JsonObject;
        } catch (error) {
          errors.push({ code: 'schema/invalid-jsonschema', path: `${base}/jsonSchema`, message: `Invalid JSON Schema: ${errorMessage(error)}` });
        }
      }
    }
    return normalized;
  }
  if (type === 'command') {
    const command = requireString(gate, 'command', base, errors);
    if (command !== undefined && hasTemplateMarker(command)) {
      errors.push({ code: 'template/disallowed-field', path: `${base}/command`, message: 'Gate commands may not use template variables' });
    }
    if (gate.cwd !== undefined && typeof gate.cwd !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/cwd`, message: 'cwd must be a string' });
    } else if (typeof gate.cwd === 'string' && hasTemplateMarker(gate.cwd)) {
      errors.push({ code: 'template/disallowed-field', path: `${base}/cwd`, message: 'Gate cwd may not use template variables' });
    }
    const timeoutMs = typeof gate.timeoutMs === 'number' ? gate.timeoutMs : 600000;
    checkInteger(timeoutMs, 1000, 3600000, `${base}/timeoutMs`, errors);
    let cwd = stageCwd;
    if (typeof gate.cwd === 'string') {
      try {
        cwd = normalizeRelativePath(gate.cwd, { allowDot: true });
      } catch (error) {
        errors.push({ code: 'path/outside-workspace', path: `${base}/cwd`, message: errorMessage(error) });
      }
    }
    const normalized: CommandGate = { type, command: command ?? '', cwd: cwd ?? '.', timeoutMs };
    return normalized;
  }
  const label = requireString(gate, 'label', base, errors);
  if (label !== undefined) disallowedTemplateDeep(label, `${base}/label`, errors);
  const normalized: ManualGate = { type, label: label ?? '' };
  return normalized;
}

function validateStage(
  raw: unknown,
  index: number,
  variables: ReadonlySet<string>,
  errors: ValidationIssue[],
): StageDef | undefined {
  const base = `/stages/${index}`;
  if (!isPlainObject(raw)) {
    errors.push({ code: 'schema/type-mismatch', path: base, message: 'Stage must be an object' });
    return undefined;
  }
  checkUnknownKeys(raw, STAGE_KEYS, base, errors);
  const id = requireString(raw, 'id', base, errors);
  if (id !== undefined && !ID_PATTERN.test(id)) {
    errors.push({ code: 'schema/type-mismatch', path: `${base}/id`, message: 'Stage id must match ^[a-z][a-z0-9-]{0,63}$' });
  }
  const name = requireString(raw, 'name', base, errors);
  const prompt = requireString(raw, 'prompt', base, errors);
  if (prompt !== undefined) {
    const template = validateTemplate(prompt, variables);
    for (const variable of template.unknown) {
      errors.push({ code: 'template/unknown-variable', path: `${base}/prompt`, message: `Unknown template variable: ${variable}` });
    }
  }
  let role: string | undefined;
  if (raw.role !== undefined) {
    if (typeof raw.role !== 'string' || !INPUT_PATTERN.test(raw.role)) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/role`, message: 'role must match the input id pattern' });
    } else {
      role = raw.role;
    }
  }
  let agentPreset: string | undefined;
  if (raw.agentPreset !== undefined) {
    if (typeof raw.agentPreset !== 'string' || raw.agentPreset.trim().length === 0) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/agentPreset`, message: 'agentPreset must be a non-empty string' });
    } else {
      agentPreset = raw.agentPreset;
    }
  }
  let model: ModelOverride | undefined;
  if (raw.model !== undefined) {
    if (!isPlainObject(raw.model)) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/model`, message: 'model must be an object' });
    } else {
      checkUnknownKeys(raw.model, MODEL_KEYS, `${base}/model`, errors);
      const provider = requireString(raw.model, 'provider', `${base}/model`, errors);
      const modelName = requireString(raw.model, 'model', `${base}/model`, errors);
      if (raw.model.reasoningEffort !== undefined && typeof raw.model.reasoningEffort !== 'string') {
        errors.push({ code: 'schema/type-mismatch', path: `${base}/model/reasoningEffort`, message: 'reasoningEffort must be a string' });
      }
      if (raw.model.maxTokens !== undefined) checkInteger(raw.model.maxTokens, 1, 10_000_000, `${base}/model/maxTokens`, errors);
      model = { provider: provider ?? '', model: modelName ?? '' };
      if (typeof raw.model.reasoningEffort === 'string') model.reasoningEffort = raw.model.reasoningEffort;
      if (typeof raw.model.maxTokens === 'number') model.maxTokens = raw.model.maxTokens;
    }
  }
  let cwd = '.';
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/cwd`, message: 'cwd must be a string' });
    } else if (hasTemplateMarker(raw.cwd)) {
      errors.push({ code: 'template/disallowed-field', path: `${base}/cwd`, message: 'cwd may not use template variables' });
    } else {
      try {
        cwd = normalizeRelativePath(raw.cwd, { allowDot: true });
      } catch (error) {
        errors.push({ code: 'path/outside-workspace', path: `${base}/cwd`, message: errorMessage(error) });
      }
    }
  }
  let writeScope: string[] | undefined;
  if (raw.writeScope !== undefined) {
    if (!Array.isArray(raw.writeScope) || raw.writeScope.some((item) => typeof item !== 'string')) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/writeScope`, message: 'writeScope must be an array of strings' });
    } else {
      writeScope = [];
      for (let itemIndex = 0; itemIndex < raw.writeScope.length; itemIndex += 1) {
        const pattern: unknown = raw.writeScope[itemIndex];
        if (hasTemplateMarker(pattern)) {
          errors.push({ code: 'template/disallowed-field', path: `${base}/writeScope/${itemIndex}`, message: 'writeScope may not use template variables' });
          continue;
        }
        try {
          writeScope.push(normalizeRelativePath(pattern, { allowDot: false, allowGlob: true }));
        } catch (error) {
          errors.push({ code: 'path/outside-workspace', path: `${base}/writeScope/${itemIndex}`, message: errorMessage(error) });
        }
      }
    }
  }
  const timeoutMs = typeof raw.timeoutMs === 'number' ? raw.timeoutMs : 1800000;
  checkInteger(timeoutMs, 1000, 86400000, `${base}/timeoutMs`, errors);
  const maxAttempts = typeof raw.maxAttempts === 'number' ? raw.maxAttempts : 3;
  checkInteger(maxAttempts, 1, 10, `${base}/maxAttempts`, errors);
  const backoffMs = typeof raw.backoffMs === 'number' ? raw.backoffMs : 0;
  checkInteger(backoffMs, 0, 3600000, `${base}/backoffMs`, errors);
  if (raw.freshSessionOnRetry !== undefined && typeof raw.freshSessionOnRetry !== 'boolean') {
    errors.push({ code: 'schema/type-mismatch', path: `${base}/freshSessionOnRetry`, message: 'freshSessionOnRetry must be boolean' });
  }
  let gates: GateDef[] = [];
  let manualCount = 0;
  if (!Array.isArray(raw.gates)) {
    errors.push({ code: 'schema/missing-field', path: `${base}/gates`, message: 'gates must be a non-empty array' });
  } else if (raw.gates.length === 0) {
    errors.push({ code: 'gate/empty', path: `${base}/gates`, message: 'A stage must declare at least one gate' });
  } else {
    const parsed = raw.gates.map((gate, gateIndex) => {
      const normalized = validateGate(gate, `${base}/gates/${gateIndex}`, cwd, variables, errors);
      if (normalized?.type === 'manual') manualCount += 1;
      return normalized;
    });
    gates = parsed.filter((gate): gate is GateDef => gate !== undefined);
    if (manualCount > 1) {
      errors.push({ code: 'gate/manual-multiple', path: `${base}/gates`, message: 'A stage may declare at most one manual gate' });
    }
  }
  let onSuccess: string | undefined;
  if (raw.onSuccess !== undefined) {
    if (typeof raw.onSuccess !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/onSuccess`, message: 'onSuccess must be a string' });
    } else {
      onSuccess = raw.onSuccess;
    }
  }
  const normalized: StageDef = {
    id: id ?? '',
    name: name ?? '',
    prompt: prompt ?? '',
    cwd,
    timeoutMs,
    maxAttempts,
    backoffMs,
    freshSessionOnRetry: raw.freshSessionOnRetry === true,
    gates,
  };
  if (role !== undefined) normalized.role = role;
  if (agentPreset !== undefined) normalized.agentPreset = agentPreset;
  if (model !== undefined) normalized.model = model;
  if (writeScope !== undefined) normalized.writeScope = writeScope;
  if (onSuccess !== undefined) normalized.onSuccess = onSuccess;
  // Scan every non-template-bearing string in the stage (prompt and artifact paths are excluded by design).
  for (const [key, value] of [
    ['id', normalized.id], ['name', normalized.name], ['role', normalized.role],
    ['agentPreset', normalized.agentPreset], ['cwd', normalized.cwd], ['onSuccess', normalized.onSuccess],
  ] as const) {
    if (typeof value === 'string') disallowedTemplateDeep(value, `${base}/${key}`, errors);
  }
  for (const [key, value] of Object.entries(normalized.model ?? {})) {
    disallowedTemplateDeep(value, `${base}/model/${key}`, errors);
  }
  for (let gateIndex = 0; gateIndex < normalized.gates.length; gateIndex += 1) {
    const gate = normalized.gates[gateIndex];
    if (!gate) continue;
    const gateBase = `${base}/gates/${gateIndex}`;
    if (gate.type === 'command') {
      disallowedTemplateDeep(gate.command, `${gateBase}/command`, errors);
      disallowedTemplateDeep(gate.cwd, `${gateBase}/cwd`, errors);
    } else if (gate.type === 'manual') {
      disallowedTemplateDeep(gate.label, `${gateBase}/label`, errors);
    }
  }
  return normalized;
}

type YamlParseResult = { ok: true; value: unknown } | { ok: false; message: string };

function parseYaml(rawText: string): YamlParseResult {
  try {
    const doc = parseDocument(rawText, { uniqueKeys: true, prettyErrors: false });
    if (doc.errors.length > 0) {
      return { ok: false, message: doc.errors[0]?.message ?? 'Invalid YAML' };
    }
    const value: unknown = doc.toJS({ maxAliasCount: 100 });
    return { ok: true, value };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/**
 * Parse and validate one workflow YAML file. All validation findings are returned
 * as stable error codes and JSON-Pointer-like paths; run creation is refused while any exist.
 */
export async function validateWorkflowSource({
  workspaceRoot,
  rawText,
  fileName,
  checkPreset,
  supportsModelOverride = true,
}: ValidateWorkflowSourceOptions): Promise<ValidationResult> {
  const errors: ValidationIssue[] = [];
  const rawBytes = Buffer.isBuffer(rawText) ? rawText : Buffer.from(rawText, 'utf8');
  const sourceHash = `sha256:${digest(rawBytes).slice(7)}`;
  if (typeof rawText !== 'string' && !Buffer.isBuffer(rawText)) {
    return { ok: false, errors: [{ code: 'schema/type-mismatch', path: '/', message: 'Workflow source must be text' }], sourceHash };
  }
  if (rawBytes.byteLength > 512 * 1024) {
    return {
      ok: false,
      errors: [{ code: 'schema/too-large', path: '/', message: 'Workflow definition exceeds 512 KiB' }],
      sourceHash,
    };
  }
  const parsed = parseYaml(rawBytes.toString('utf8'));
  if (!parsed.ok) {
    return {
      ok: false,
      errors: [{ code: 'schema/invalid-yaml', path: '/', message: parsed.message }],
      sourceHash,
    };
  }
  const source = parsed.value;
  if (!isPlainObject(source)) {
    return {
      ok: false,
      errors: [{ code: 'schema/type-mismatch', path: '/', message: 'Workflow definition must be a mapping' }],
      sourceHash,
    };
  }
  checkUnknownKeys(source, TOP_KEYS, '', errors);
  if (!('schemaVersion' in source)) {
    errors.push({ code: 'schema/missing-field', path: '/schemaVersion', message: 'Missing required field: schemaVersion' });
  } else if (source.schemaVersion !== 1) {
    errors.push({ code: 'schema/type-mismatch', path: '/schemaVersion', message: 'schemaVersion must be 1' });
  }
  const id = requireString(source, 'id', '', errors);
  if (id !== undefined && !ID_PATTERN.test(id)) {
    errors.push({ code: 'schema/type-mismatch', path: '/id', message: 'id must match ^[a-z][a-z0-9-]{0,63}$' });
  }
  if (id !== undefined && fileName !== undefined) {
    const expected = fileName.replace(/\.ya?ml$/i, '');
    if (id !== expected) {
      errors.push({ code: 'schema/id-filename-mismatch', path: '/id', message: `Definition id must match file name ${expected}` });
    }
  }
  const name = requireString(source, 'name', '', errors);
  if (source.description !== undefined && typeof source.description !== 'string') {
    errors.push({ code: 'schema/type-mismatch', path: '/description', message: 'description must be a string' });
  }
  if (!('version' in source)) {
    errors.push({ code: 'schema/missing-field', path: '/version', message: 'Missing required field: version' });
  } else if (!Number.isInteger(source.version) || (source.version as number) < 1) {
    errors.push({ code: 'schema/type-mismatch', path: '/version', message: 'version must be an integer >= 1' });
  }
  const inputs = validateInputs(source.inputs, errors);
  const inputKeys = Object.keys(inputs);
  const variables = variableWhitelist(inputKeys);
  let stages: (StageDef | undefined)[] = [];
  if (!Array.isArray(source.stages)) {
    errors.push({ code: 'schema/missing-field', path: '/stages', message: 'stages must be a non-empty array' });
  } else {
    if (source.stages.length === 0 || source.stages.length > 32) {
      errors.push({ code: 'schema/type-mismatch', path: '/stages', message: 'stages must contain between 1 and 32 items' });
    }
    stages = source.stages.map((stage, index) => validateStage(stage, index, variables, errors));
    const ids = stages.map((stage) => stage?.id).filter((value): value is string => typeof value === 'string');
    if (new Set(ids).size !== ids.length) {
      errors.push({ code: 'schema/type-mismatch', path: '/stages', message: 'Stage ids must be unique' });
    }
    stages.forEach((stage, index) => {
      if (!stage) return;
      const isLast = index === stages.length - 1;
      if (isLast) {
        if (stage.onSuccess !== undefined) {
          errors.push({ code: 'graph/non-linear', path: `/stages/${index}/onSuccess`, message: 'The last stage must omit onSuccess' });
        }
      } else {
        const expectedNext = stages[index + 1]?.id;
        if (stage.onSuccess === undefined) {
          errors.push({ code: 'graph/non-linear', path: `/stages/${index}/onSuccess`, message: 'A non-terminal stage must declare onSuccess' });
        } else if (stage.onSuccess !== expectedNext) {
          if (!ids.includes(stage.onSuccess)) {
            errors.push({ code: 'ref/stage-not-found', path: `/stages/${index}/onSuccess`, message: `Unknown stage: ${stage.onSuccess}` });
          } else {
            errors.push({ code: 'graph/non-linear', path: `/stages/${index}/onSuccess`, message: `P0 requires onSuccess to name the immediately following stage (${expectedNext})` });
          }
        }
      }
    });
  }
  if (source.description !== undefined) disallowedTemplateDeep(source.description, '/description', errors);
  if (typeof name === 'string') disallowedTemplateDeep(name, '/name', errors);
  if (id !== undefined) disallowedTemplateDeep(id, '/id', errors);

  const roleHashes: RoleHashes = {};
  const roleContents: RoleContents = {};
  const rolePaths: RolePaths = {};
  if (workspaceRoot && stages.length > 0) {
    for (const stage of stages) {
      if (!stage) continue;
      const stageIndex = stages.indexOf(stage);
      if (stage.cwd !== undefined) {
        try {
          const info = await isDirectoryInside(workspaceRoot, stage.cwd);
          if (!info.isDirectory) {
            errors.push({ code: 'path/not-found', path: `/stages/${stageIndex}/cwd`, message: `Stage cwd is not an existing directory: ${stage.cwd}` });
          }
        } catch (error) {
          errors.push({ code: 'path/outside-workspace', path: `/stages/${stageIndex}/cwd`, message: errorMessage(error) });
        }
      }
      for (let gateIndex = 0; gateIndex < stage.gates.length; gateIndex += 1) {
        const gate = stage.gates[gateIndex];
        if (!gate) continue;
        const gateBase = `/stages/${stageIndex}/gates/${gateIndex}`;
        if (gate.type === 'artifact') {
          try {
            const sample = gate.path.replace(TEMPLATE_PATTERN, 'sample');
            await resolveInsideWorkspace(workspaceRoot, sample);
          } catch (error) {
            errors.push({ code: 'path/outside-workspace', path: `${gateBase}/path`, message: errorMessage(error) });
          }
        } else if (gate.type === 'command') {
          try {
            const info = await isDirectoryInside(workspaceRoot, gate.cwd ?? stage.cwd);
            if (!info.isDirectory) {
              errors.push({ code: 'path/not-found', path: `${gateBase}/cwd`, message: `Gate cwd is not an existing directory: ${gate.cwd}` });
            }
          } catch (error) {
            errors.push({ code: 'path/outside-workspace', path: `${gateBase}/cwd`, message: errorMessage(error) });
          }
        }
      }
      if (stage.model && !supportsModelOverride) {
        errors.push({ code: 'model/unsupported', path: `/stages/${stageIndex}/model`, message: 'This host adapter does not support per-stage model overrides' });
      }
      if (stage.agentPreset !== undefined && typeof checkPreset === 'function') {
        let resolved = false;
        let reason = 'preset is unavailable';
        try {
          resolved = await checkPreset(stage.agentPreset);
        } catch (error) {
          reason = errorMessage(error);
        }
        if (!resolved) {
          errors.push({ code: 'preset/unresolvable', path: `/stages/${stageIndex}/agentPreset`, message: `Agent preset cannot be resolved: ${stage.agentPreset} (${reason})` });
        }
      }
      if (stage.role !== undefined && !(stage.role in roleHashes)) {
        const rolePath = path.posix.join('.dsh-plugin-workflow', 'roles', `${stage.role}.md`);
        try {
          const role = await readWorkspaceFile(workspaceRoot, rolePath, { maxBytes: 512 * 1024 });
          roleHashes[stage.role] = role.sha256;
          roleContents[stage.role] = role.text;
          rolePaths[stage.role] = role.relative;
        } catch (error) {
          errors.push({ code: 'ref/role-not-found', path: `/stages/${stageIndex}/role`, message: `Role file is unavailable: ${rolePath} (${errorMessage(error)})` });
        }
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, sourceHash };
  }
  const validStages = stages.filter((stage): stage is StageDef => stage !== undefined);
  if (id === undefined || name === undefined || typeof source.version !== 'number') {
    throw new Error('Validated definition is missing required scalar fields');
  }
  const definition: WorkflowDefinitionV1 = {
    schemaVersion: 1,
    id,
    name,
    ...(typeof source.description === 'string' ? { description: source.description } : {}),
    version: source.version,
    inputs,
    stages: validStages,
  };
  const definitionHash = digest(canonicalJson(definition));
  return {
    ok: true,
    errors: [],
    definition,
    definitionHash,
    sourceHash,
    roleHashes,
    roleContents,
    rolePaths,
  };
}

export function workflowDirectory(root: string): string {
  return path.join(root, '.dsh-plugin-workflow');
}
