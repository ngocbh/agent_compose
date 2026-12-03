/** The `dict(str, V)` type: its carrier, shape, labels, levels, resolution and overlap. */
import { describe, expect, test } from "bun:test";

import { builtinType, readTypedefs, shownTypeLabel, typeFor } from "../../src/typesys/types.ts";
import {
  canonicalTypeLabel,
  dictType,
  FileRef,
  inboxType,
  isDictType,
  isPlainObject,
  memoryType,
  normalizeFiles,
  Type,
  TypeCheckError,
  typeEquals,
  typeLevels,
  typesOverlap,
  ValueKind,
} from "../../src/typesys/values.ts";

const INT = Type.scalar(ValueKind.INTEGER);
const STR = Type.scalar(ValueKind.STRING);
const OBJECT = Type.scalar(ValueKind.OBJECT);
const NONE = readTypedefs({});
const REG = readTypedefs({
  Name: "str",
  Side: "Literal(buy, sell)",
  Price: { amount: "float" },
});

/** Return the message of the `TypeCheckError` `typeFor(text, registry)` throws. */
function typeForError(text: string, registry = REG): string {
  try {
    typeFor(text, registry);
  } catch (error) {
    expect(error).toBeInstanceOf(TypeCheckError);
    return (error as TypeCheckError).message;
  }
  throw new Error(`typeFor(${JSON.stringify(text)}) did not throw`);
}

describe("the carrier", () => {
  test("dictType builds kind object with the value type as its element", () => {
    const typ = dictType(INT);
    expect([typ.kind, typ.element, typ.nullable]).toEqual([ValueKind.OBJECT, INT, false]);
  });

  test("isDictType tells a dict from object, a record, a list and an inbox", () => {
    expect(isDictType(dictType(INT))).toBe(true);
    for (const other of [OBJECT, typeFor("Price", REG), typeFor("list(int)", NONE), inboxType(STR)]) {
      expect(isDictType(other)).toBe(false);
    }
  });

  test("a dict isn't a plain object", () => {
    expect(isPlainObject(dictType(INT))).toBe(false);
    expect(isPlainObject(OBJECT)).toBe(true);
    expect(isPlainObject(typeFor("Price", REG))).toBe(false);
  });

  test("typeEquals tells dicts apart by their value type, and from object", () => {
    expect(typeEquals(dictType(INT), typeFor("dict(str, int)", NONE))).toBe(true);
    expect(typeEquals(dictType(INT), dictType(STR))).toBe(false);
    expect(typeEquals(dictType(INT), OBJECT)).toBe(false);
  });

  test("validateShape accepts a dict", () => {
    dictType(INT).validateShape();
    typeFor("dict(str, Optional(list(Price)))", REG).validateShape();
  });

  test.each([
    ["fields", { fields: new Map([["a", INT]]), required: new Set(["a"]) }, "a type may declare only one structural refinement"],
    ["members", { members: [typeFor("Price", REG), typeFor("Price", REG)] }, "a type may declare only one structural refinement"],
    ["tags", { tags: new Set(["a"]) }, "only string types may declare variant tags"],
  ] as const)("validateShape refuses a dict with %s", (_name, refinement, message) => {
    const typ = new Type({ kind: ValueKind.OBJECT, element: INT, ...refinement });
    expect(() => typ.validateShape()).toThrow(RangeError);
    expect(() => typ.validateShape()).toThrow(message);
  });

  test.each([
    ["an inbox", inboxType(STR)],
    ["a memory", memoryType("FileMemory", null)],
  ])("validateShape refuses a dict holding %s", (_name, element) => {
    expect(() => dictType(element).validateShape()).toThrow("a dict's values are never inboxes or memories");
  });
});

describe("labels and levels", () => {
  test("canonicalTypeLabel spells the key type and the value type", () => {
    expect(canonicalTypeLabel(typeFor("dict(str, int)", NONE))).toBe("dict(str,int)");
    expect(canonicalTypeLabel(typeFor("Optional(dict(str, list(file)))", NONE))).toBe("Optional(dict(str,list(file)))");
    expect(canonicalTypeLabel(typeFor("dict(str, Price)", REG))).toBe('dict(str,{"amount":float})');
  });

  test("shownTypeLabel names the built-in Message", () => {
    expect(shownTypeLabel(typeFor("dict(str, Message)", NONE))).toBe("dict(str,Message)");
  });

  test("a dict is a level", () => {
    expect(typeLevels(dictType(INT))).toBe(1);
    expect(typeLevels(typeFor("dict(str, list(int))", NONE))).toBe(2);
    expect(typeLevels(typeFor("list(dict(str, Price))", REG))).toBe(3);
  });
});

describe("resolving dict(K, V)", () => {
  test.each(["dict(str, int)", "dict(Name, int)", "Dict(str, int)"])("%s has text keys", (text) => {
    const typ = typeFor(text, REG);
    expect(isDictType(typ)).toBe(true);
    expect(typ.element).toEqual(INT);
  });

  test.each([
    "int",
    "bool",
    "Literal(a, b)",
    "Side",
    "Optional(str)",
    "float",
    "date",
    "Any",
    "object",
    "Price",
    "list(str)",
    "file",
  ])("a %s key is refused", (key) => {
    expect(typeForError(`dict(${key}, float)`)).toBe(
      `a dict's keys are text: write 'dict(str, float)', not 'dict(${key}, float)'`,
    );
  });

  test("the value type resolves", () => {
    expect(typeFor("dict(str, Price)", REG).element).toEqual(typeFor("Price", REG));
    expect(typeFor("dict(str, Message)", NONE).element).toBe(builtinType("Message")!);
    expect(canonicalTypeLabel(typeFor("dict(str, list(Optional(int)))", NONE).element!)).toBe("list(Optional(int))");
    expect(typeForError("dict(str, Union(int, str))", NONE)).toBe("Union(int, str): member 'int' is not a record");
  });

  test("a dict holds no inbox or memory", () => {
    expect(typeForError("dict(str, Inbox(str))", NONE)).toBe(
      "an inbox is a whole input; it can't be a dict key or value in 'dict(str, Inbox(str))'",
    );
    expect(typeForError("dict(str, FileMemory)", NONE)).toBe(
      "a memory is never a dict key or value in 'dict(str, FileMemory)'",
    );
  });
});

describe("values", () => {
  test("a dict's values still read as object's do: a nested file becomes its mapping", () => {
    const file = new FileRef({ uri: "file:///a.txt" });
    const read = normalizeFiles(dictType(INT), { a: file }) as { a: unknown };
    expect(normalizeFiles(OBJECT, { a: file })).toStrictEqual({ a: { uri: "file:///a.txt", mime: null, name: null } });
    expect(read.a).not.toBeInstanceOf(FileRef);
    expect(read).toStrictEqual({ a: { uri: "file:///a.txt", mime: null, name: null } });
  });
});

describe("overlap", () => {
  const record = typeFor("Price", REG);

  test("a dict overlaps every dict, record and plain object, and file", () => {
    for (const other of [dictType(INT), dictType(STR), record, OBJECT, Type.scalar(ValueKind.FILE)]) {
      expect(typesOverlap(dictType(INT), other)).toBe(true);
      expect(typesOverlap(other, dictType(INT))).toBe(true);
    }
  });

  test("a dict overlaps no list or scalar", () => {
    for (const other of [typeFor("list(int)", NONE), INT, STR]) {
      expect(typesOverlap(dictType(INT), other)).toBe(false);
    }
  });

  test("union members told apart only by a dict's value type overlap", () => {
    const registry = readTypedefs({ A: { x: "dict(str, int)" }, B: { x: "dict(str, str)" } });
    expect(typeForError("Union(A, B)", registry)).toContain("can match the same value");
  });
});
