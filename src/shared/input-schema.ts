/** The JSON Schema subset that describes what a tool takes, and its check, without a dependency. */
import { ProtocolError } from "./protocol.js";
import { isJsonObject } from "./validate.js";

export interface InputSchema {
  type: "string" | "integer" | "boolean" | "object";
  description?: string;
  minLength?: number;
  minimum?: number;
  properties?: Readonly<Record<string, InputSchema>>;
  required?: readonly string[];
  /** Schema of the values whose key is not in `properties`; without it, they are taken as they are. */
  additionalProperties?: InputSchema;
}

const EXPECTED = { string: "a string", integer: "an integer", boolean: "a boolean", object: "an object" };

const IS_TYPE: Record<InputSchema["type"], (value: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  integer: Number.isInteger,
  boolean: (v) => typeof v === "boolean",
  object: isJsonObject,
};

/** Throws an `invalid` error that names the field as the caller wrote it, unless `value` fits `schema`. */
export function checkInput(schema: InputSchema, value: unknown, name: string): void {
  const refuse = (what: string) => {
    throw new ProtocolError("invalid", `${name} ${what}`);
  };
  if (!IS_TYPE[schema.type](value)) refuse(`must be ${EXPECTED[schema.type]}`);
  if (schema.minLength !== undefined && (value as string).length < schema.minLength) refuse("must not be empty");
  if (schema.minimum !== undefined && (value as number) < schema.minimum) refuse(`must be at least ${schema.minimum}`);
  if (schema.type !== "object") return;

  const given = value as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    if (given[key] === undefined) throw new ProtocolError("invalid", `${name}: ${key} is required`);
  }
  for (const [key, field] of Object.entries(given)) {
    const fieldSchema = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties![key] : schema.additionalProperties;
    if (fieldSchema && field !== undefined) checkInput(fieldSchema, field, `${name}: ${key}`);
  }
}
