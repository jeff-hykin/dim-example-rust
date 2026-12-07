// Module RPC calls over zenoh, as dimos's own ZenohRPC makes them (dimos/protocol/rpc/zenohrpc.py).
//
// A call is a zenoh query on `dimos/rpc/<address>/<method>` whose payload is the CBOR of `[args, kwargs]`. A module's
// address is `runs/<random hex>/modules/<instance name>` (new each run), or in a hosted run
// `runs/<run id>/hosts/<host>/modules/<instance name>`; the Coordinators' `list_modules` gives them (listModules). The answer
// is a reply holding the CBOR of the return value, or an error reply with encoding `dimos/rpc-exception` holding the
// CBOR of `{type_name, type_module, args, traceback}`. The CBOR is dimos's (dimos/protocol/encode/cbor.py): plain CBOR
// plus tags 4040-4060 for Python values, of which a page sends two: 4047, a message as its class and LCM bytes, and
// 4044, a NumPy array. Results come back with any of them.

/** dimos's CBOR tags (dimos/protocol/encode/cbor.py) */
const TAG = {
    tuple: 4040,
    namedtuple: 4041,
    set: 4042,
    frozenset: 4043,
    ndarray: 4044,
    npscalar: 4045,
    enum: 4046,
    msg: 4047,
    dataclass: 4048,
    pydantic: 4049,
    path: 4050,
    class: 4051,
    function: 4052,
    partial: 4053,
    custom: 4054,
    registered: 4055,
    dict: 4056,
    genericAlias: 4057,
    union: 4058,
    ellipsis: 4059,
    literal: 4060,
}
export const EXCEPTION_ENCODING = "dimos/rpc-exception"
/** A decoded message's Python class ("module:qualname"), so a result passed back into a call stays that class. */
export const MSG_REF = Symbol.for("dim-app.msgRef")

const MSG_MARK = Symbol("dim-app.msg")
const NDARRAY_MARK = Symbol("dim-app.ndarray")
const MAX_DEPTH = 100
const utf8 = new TextEncoder()
const utf8Strict = new TextDecoder("utf-8", { fatal: true })

/** A failed call: the method raised (`code` "exception", with the remote `traceback`), or no module answered. */
export class DimRpcError extends Error {
    /**
     * @param {string} code "exception" | "no_answer" | "bad_reply"
     * @param {string} message
     * @param {{ method?: string, typeName?: string, typeModule?: string, args?: unknown[], traceback?: string }} [details]
     */
    constructor(code, message, details = {}) {
        super(message)
        this.name = "DimRpcError"
        this.code = code
        this.method = details.method
        this.typeName = details.typeName
        this.typeModule = details.typeModule
        this.args = details.args
        this.traceback = details.traceback
    }
}

/**
 * `{ instance, method, key }` of "<instance>.<method>", e.g. "fleet/robot0/navigator.plan": the instance is a module's
 * instance name (namespaces and instance names never hold a dot) or its RPC address, the key the query on an address.
 */
export function rpcName(name) {
    const match = /^([^.\s]+)\.([A-Za-z_]\w*)$/.exec(String(name))
    if (!match || match[1].startsWith("/") || match[1].endsWith("/")) {
        throw new Error(`[dim-app] not a module method: ${JSON.stringify(name)} (use "<instance name>.<method>")`)
    }
    const [, instance, method] = match
    return { instance, method, key: `dimos/rpc/${instance}/${method}` }
}

/** A plain run's Coordinator: the one RPC address that doesn't change between runs. */
export const COORDINATOR = "Coordinator"
/** Where Coordinators answer list_modules: a plain run's, and a hosted run's on each Host (dimos/hosted/protocol.py). */
export const LIST_MODULES_KEYS = [
    "dimos/rpc/Coordinator/list_modules",
    "dimos/rpc/runs/*/hosts/*/coordinator/list_modules",
]

/** Whether `instance` is already an RPC address (a Coordinator, or `runs/...`, a plain or hosted run's module). */
export function isRpcAddress(instance) {
    return instance === COORDINATOR || instance.startsWith("runs/")
}

/** Whether `address` is a Coordinator's (it has no get_rpc_signatures): "Coordinator", or a hosted run's per Host. */
export function isCoordinatorAddress(address) {
    return address === COORDINATOR || /^runs\/[^/]+\/hosts\/[^/]+\/coordinator$/.test(address)
}

/**
 * Every running module's ModuleDescriptor ([class_name, qualified_path, rpc_names, rpc_name, instance_name]), from
 * every Coordinator that answers list_modules: a plain run's first, then each hosted run's Hosts in address order, so
 * the same name always finds the same instance. Both queries end once every Coordinator has answered (no Coordinator
 * ends one at once). Rejects with a DimRpcError "no_answer" when none answers.
 * @param {any} client the zenoh-gateway client
 * @param {{ timeoutMs?: number, decodeMsg: (type: string, bytes: Uint8Array, ref: string) => unknown }} options
 */
export async function listModules(client, { timeoutMs = 30_000, decodeMsg }) {
    const payload = encodeCbor([[], {}], () => new Uint8Array())
    const answers = await Promise.all(
        LIST_MODULES_KEYS.map((key) => client.get(key, { payload, timeoutMs, target: "all", consolidation: "none" })),
    )
    const [plain, hosted] = answers.map((replies) =>
        replies.flatMap((reply) => {
            try {
                const value = reply.error ? null : decodeCbor(reply.bytes, decodeMsg)
                return Array.isArray(value) ? [value] : []
            } catch {
                return []
            }
        })
    )
    if (!plain.length && !hosted.length) {
        throw new DimRpcError("no_answer", "no dimos Coordinator answered list_modules (is a blueprint running?)", {
            method: `${COORDINATOR}.list_modules`,
        })
    }
    const firstAddress = (list) => String(list[0]?.[3] ?? "")
    hosted.sort((a, b) => firstAddress(a).localeCompare(firstAddress(b)))
    return [...plain, ...hosted].flat()
}

/**
 * The RPC address of module `instance` in listModules' answer: the first with that instance name, else the one of that
 * class; undefined when there is none. A class with several instance names (namespaced robots) throws: name the
 * instance. The same name in two runs or Hosts finds the first (listModules' order); a full address picks another.
 */
export function moduleAddress(descriptors, instance) {
    const listed = (descriptors ?? []).map(([className, , , address, instanceName]) => ({
        className,
        address,
        instanceName,
    }))
    const named = listed.find(({ instanceName }) => instanceName === instance)
    if (named) {
        return named.address
    }
    const ofClass = listed.filter(({ className }) => className === instance)
    const names = [...new Set(ofClass.map(({ instanceName }) => instanceName))]
    if (names.length > 1) {
        throw new Error(
            `[dim-app] ${instance} has several instances (${names.join(", ")}): call one by its instance name`,
        )
    }
    return ofClass[0]?.address
}

/** The Python class dimos keeps message type `<pkg>.<Type>` in: dimos/msgs/<pkg>/<Type>.py's `<Type>`. */
export function msgRef(type) {
    const [pkg, name] = String(type).split(".")
    if (!pkg || !name) {
        throw new Error(`[dim-app] not a message type: ${JSON.stringify(type)} (use "<pkg>.<Type>")`)
    }
    return `dimos.msgs.${pkg}.${name}:${name}`
}

/** The message type `<pkg>.<Type>` of a Python class "a.b.<pkg>.<Module>:<Type>". */
export function msgTypeOfRef(ref) {
    const [module, qualname] = String(ref).split(":")
    const parts = module.split(".")
    return `${parts.at(-2)}.${qualname}`
}

/**
 * A message argument: `value` (a plain object, fields left out are zero) sent as dimos message type `type`. Only needed
 * where the method's signature doesn't name the class (`list[Twist]`, `Twist | None`): a parameter annotated with a
 * message class gets a plain object converted by itself. `ref` is the Python class (default `msgRef(type)`).
 */
export function rpcMsg(type, value, ref = msgRef(type)) {
    return { [MSG_MARK]: true, type, value, ref }
}

const isPlainObject = (value) =>
    value !== null && typeof value === "object" && !value[MSG_MARK] && !value[MSG_REF] && !value[NDARRAY_MARK] &&
    Object.getPrototypeOf(value) === Object.prototype

/**
 * `[args, kwargs]` with each plain object given to a message-typed parameter made a message argument. `params` is the
 * method's from `get_rpc_signatures` (each `{ name, kind, annotation }`, the annotation a message class's
 * "module:qualname"); `isMsgType(type)` says whether the codec knows "<pkg>.<Type>".
 */
export function convertBySignature(params, args, kwargs, isMsgType) {
    const typeOf = (param) => {
        const ref = param?.annotation
        return typeof ref === "string" && ref.includes(":") && isMsgType(msgTypeOfRef(ref)) ? msgTypeOfRef(ref) : null
    }
    const convert = (param, value) => {
        const type = typeOf(param)
        return type && isPlainObject(value) ? rpcMsg(type, value, param.annotation) : value
    }
    const positional = params.filter((param) => ["POSITIONAL_ONLY", "POSITIONAL_OR_KEYWORD"].includes(param.kind))
    const byName = new Map(params.filter((param) => param.kind !== "POSITIONAL_ONLY").map((p) => [p.name, p]))
    return [
        args.map((value, index) => convert(positional[index], value)),
        Object.fromEntries(Object.entries(kwargs).map(([name, value]) => [name, convert(byName.get(name), value)])),
    ]
}

/** A NumPy array argument with a shape: `data` is a typed array of every element, row-major. */
export function ndarray(data, shape) {
    return { [NDARRAY_MARK]: true, data, shape }
}

// typed array <-> NumPy dtype (little endian, as every browser platform is)
const DTYPES = [
    [Int8Array, "|i1"],
    [Uint8ClampedArray, "|u1"],
    [Int16Array, "<i2"],
    [Uint16Array, "<u2"],
    [Int32Array, "<i4"],
    [Uint32Array, "<u4"],
    [BigInt64Array, "<i8"],
    [BigUint64Array, "<u8"],
    [Float32Array, "<f4"],
    [Float64Array, "<f8"],
]
const DTYPE_OF_ARRAY = new Map(DTYPES.map(([array, dtype]) => [array.prototype, dtype]))
const ARRAY_OF_DTYPE = new Map([...DTYPES.map(([array, dtype]) => [dtype, array]), ["|u1", Uint8Array], [
    "|b1",
    Uint8Array,
]])

class Writer {
    chunks = []
    #buf = new Uint8Array(256)
    #view = new DataView(this.#buf.buffer)
    #at = 0

    #reserve(n) {
        if (this.#at + n > this.#buf.length) {
            this.#flush()
            if (n > this.#buf.length) {
                this.#buf = new Uint8Array(Math.max(n, this.#buf.length * 2))
                this.#view = new DataView(this.#buf.buffer)
            }
        }
        const at = this.#at
        this.#at += n
        return at
    }

    #flush() {
        if (this.#at > 0) {
            this.chunks.push(this.#buf.slice(0, this.#at))
            this.#at = 0
        }
    }

    head(major, n) {
        const type = major << 5
        if (typeof n === "bigint" || n > 0xffffffff) {
            const at = this.#reserve(9)
            this.#view.setUint8(at, type | 27)
            this.#view.setBigUint64(at + 1, BigInt(n))
        } else if (n < 24) {
            this.#view.setUint8(this.#reserve(1), type | n)
        } else if (n < 0x100) {
            const at = this.#reserve(2)
            this.#view.setUint8(at, type | 24)
            this.#view.setUint8(at + 1, n)
        } else if (n < 0x10000) {
            const at = this.#reserve(3)
            this.#view.setUint8(at, type | 25)
            this.#view.setUint16(at + 1, n)
        } else {
            const at = this.#reserve(5)
            this.#view.setUint8(at, type | 26)
            this.#view.setUint32(at + 1, n)
        }
    }

    float(n) {
        const at = this.#reserve(9)
        this.#view.setUint8(at, 0xfb)
        this.#view.setFloat64(at + 1, n)
    }

    bytes(bytes, major = 2) {
        this.head(major, bytes.byteLength)
        this.#flush()
        this.chunks.push(bytes)
    }

    finish() {
        this.#flush()
        const out = new Uint8Array(this.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
        let at = 0
        for (const chunk of this.chunks) {
            out.set(chunk, at)
            at += chunk.byteLength
        }
        return out
    }
}

const viewBytes = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength)

/**
 * dimos CBOR of `value`. `encodeMsg(type, value)` gives a message's LCM bytes (`type` is "<pkg>.<Type>").
 * @param {unknown} value
 * @param {(type: string, value: unknown) => Uint8Array} encodeMsg
 */
export function encodeCbor(value, encodeMsg) {
    const w = new Writer()
    const write = (value, path, depth) => {
        if (depth > MAX_DEPTH) {
            throw new TypeError(`${path}: nests deeper than ${MAX_DEPTH} levels`)
        }
        if (value === null || value === undefined) {
            return w.head(7, 22)
        }
        switch (typeof value) {
            case "boolean":
                return w.head(7, value ? 21 : 20)
            case "number":
                if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
                    return value < 0 ? w.head(1, -1 - value) : w.head(0, value)
                }
                return w.float(value)
            case "bigint":
                if (value < -(2n ** 63n) || value >= 2n ** 64n) {
                    throw new TypeError(`${path}: a bigint must fit 64 bits`)
                }
                return value < 0n ? w.head(1, -1n - value) : w.head(0, value)
            case "string":
                return w.bytes(utf8.encode(value), 3)
        }
        if (typeof value !== "object") {
            throw new TypeError(`${path}: a ${typeof value} can't be sent`)
        }
        if (value[MSG_MARK] || value[MSG_REF]) {
            const type = value[MSG_MARK] ? value.type : msgTypeOfRef(value[MSG_REF])
            const ref = value[MSG_MARK] ? value.ref : value[MSG_REF]
            w.head(6, TAG.msg)
            w.head(4, 2)
            write(ref, path, depth + 1)
            return w.bytes(encodeMsg(type, value[MSG_MARK] ? value.value : value))
        }
        if (
            value[NDARRAY_MARK] ||
            (ArrayBuffer.isView(value) && !(value instanceof Uint8Array) && !(value instanceof DataView))
        ) {
            const data = value[NDARRAY_MARK] ? value.data : value
            const dtype = DTYPE_OF_ARRAY.get(Object.getPrototypeOf(data)) ??
                (data instanceof Uint8Array ? "|u1" : undefined)
            if (!dtype) {
                throw new TypeError(`${path}: ndarray data must be a typed array`)
            }
            const shape = value[NDARRAY_MARK] ? value.shape : [data.length]
            if (shape.reduce((a, b) => a * b, 1) !== data.length) {
                throw new TypeError(`${path}: shape [${shape}] doesn't hold ${data.length} elements`)
            }
            w.head(6, TAG.ndarray)
            w.head(4, 3)
            write(dtype, path, depth + 1)
            write(shape, path, depth + 1)
            return w.bytes(viewBytes(data))
        }
        if (value instanceof Uint8Array || value instanceof DataView) {
            return w.bytes(viewBytes(value))
        }
        if (value instanceof ArrayBuffer) {
            return w.bytes(new Uint8Array(value))
        }
        if (Array.isArray(value)) {
            w.head(4, value.length)
            value.forEach((item, index) => write(item, `${path}[${index}]`, depth + 1))
            return
        }
        if (value instanceof Map) {
            // a dict whose keys aren't all strings
            w.head(6, TAG.dict)
            w.head(4, value.size)
            for (const [key, item] of value) {
                w.head(4, 2)
                write(key, path, depth + 1)
                write(item, `${path}[${String(key)}]`, depth + 1)
            }
            return
        }
        const proto = Object.getPrototypeOf(value)
        if (proto !== Object.prototype && proto !== null) {
            throw new TypeError(`${path}: a ${proto.constructor?.name ?? "class"} instance can't be sent`)
        }
        const entries = Object.entries(value).filter(([, item]) => item !== undefined)
        w.head(5, entries.length)
        for (const [name, item] of entries) {
            write(name, path, depth + 1)
            write(item, `${path}.${name}`, depth + 1)
        }
    }
    write(value, "value", 0)
    return w.finish()
}

/** Typed array `data` (little-endian bytes) as dtype `dtype`, or null when no typed array holds it. */
function typedArray(dtype, bytes) {
    let array = ARRAY_OF_DTYPE.get(dtype)
    if (!array && dtype[0] === ">") {
        // big endian: swap each element into little endian
        array = ARRAY_OF_DTYPE.get(`<${dtype.slice(1)}`)
        if (array) {
            const size = array.BYTES_PER_ELEMENT
            const swapped = new Uint8Array(bytes.byteLength)
            for (let at = 0; at < bytes.byteLength; at += size) {
                for (let i = 0; i < size; i++) {
                    swapped[at + i] = bytes[at + size - 1 - i]
                }
            }
            bytes = swapped
        }
    }
    if (!array) {
        return null
    }
    // a typed array needs an aligned start, which a slice of the reply seldom has: the copy gives it one
    const copy = bytes.slice()
    return new array(copy.buffer, 0, copy.byteLength / array.BYTES_PER_ELEMENT)
}

const fromBigInt = (n) => (n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n)

function halfFloat(bits) {
    const exponent = (bits >> 10) & 0x1f
    const fraction = bits & 0x3ff
    const sign = bits & 0x8000 ? -1 : 1
    if (exponent === 0) {
        return sign * 2 ** -14 * (fraction / 1024)
    }
    if (exponent === 0x1f) {
        return fraction ? NaN : sign * Infinity
    }
    return sign * 2 ** (exponent - 15) * (1 + fraction / 1024)
}

/**
 * A page value for dimos CBOR `bytes`: messages decoded by `decodeMsg(type, bytes, ref)`, NumPy arrays as typed arrays
 * (`{ dtype, shape, data }` past one dimension), tuples and sets as arrays, dataclasses and pydantic models as their
 * fields, enums as their value, a dict with non-string keys as a Map, integers past 2^53 as bigints.
 * @param {Uint8Array} bytes
 * @param {(type: string, bytes: Uint8Array, ref: string) => unknown} decodeMsg
 */
export function decodeCbor(bytes, decodeMsg) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let at = 0
    const take = (n) => {
        if (at + n > bytes.byteLength) {
            throw new Error("truncated CBOR")
        }
        const start = at
        at += n
        return start
    }
    const argument = (info) => {
        if (info < 24) {
            return info
        }
        if (info === 24) {
            return view.getUint8(take(1))
        }
        if (info === 25) {
            return view.getUint16(take(2))
        }
        if (info === 26) {
            return view.getUint32(take(4))
        }
        if (info === 27) {
            return fromBigInt(view.getBigUint64(take(8)))
        }
        throw new Error(`unsupported CBOR length (additional info ${info})`)
    }
    const chunks = (major, info) => {
        if (info !== 31) {
            const n = Number(argument(info))
            return bytes.subarray(take(n), at)
        }
        // indefinite length: definite chunks until the break
        const parts = []
        while (view.getUint8(at) !== 0xff) {
            const head = view.getUint8(take(1))
            if (head >> 5 !== major) {
                throw new Error("bad chunk in an indefinite-length string")
            }
            parts.push(chunks(major, head & 0x1f))
        }
        at++
        const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
        let offset = 0
        for (const part of parts) {
            out.set(part, offset)
            offset += part.byteLength
        }
        return out
    }
    const items = (info, each) => {
        if (info === 31) {
            while (view.getUint8(at) !== 0xff) {
                each()
            }
            at++
            return
        }
        const n = Number(argument(info))
        for (let i = 0; i < n; i++) {
            each()
        }
    }
    const read = (depth) => {
        if (depth > MAX_DEPTH) {
            throw new Error(`CBOR nests deeper than ${MAX_DEPTH} levels`)
        }
        const head = view.getUint8(take(1))
        const major = head >> 5
        const info = head & 0x1f
        switch (major) {
            case 0:
                return argument(info)
            case 1: {
                const n = argument(info)
                return typeof n === "bigint" ? fromBigInt(-1n - n) : -1 - n
            }
            case 2:
                return chunks(2, info).slice()
            case 3:
                return utf8Strict.decode(chunks(3, info))
            case 4: {
                const out = []
                items(info, () => out.push(read(depth + 1)))
                return out
            }
            case 5: {
                const out = {}
                items(info, () => {
                    const key = read(depth + 1)
                    // defined, not assigned: a key named __proto__ stays plain data
                    Object.defineProperty(out, String(key), {
                        value: read(depth + 1),
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    })
                })
                return out
            }
            case 6:
                return tagged(Number(argument(info)), read(depth + 1))
            default:
                if (info === 20 || info === 21) {
                    return info === 21
                }
                if (info === 22 || info === 23) {
                    return null
                }
                if (info === 25) {
                    return halfFloat(view.getUint16(take(2)))
                }
                if (info === 26) {
                    return view.getFloat32(take(4))
                }
                if (info === 27) {
                    return view.getFloat64(take(8))
                }
                throw new Error(`unsupported CBOR simple value ${info}`)
        }
    }
    const tagged = (tag, value) => {
        switch (tag) {
            case 2:
            case 3: {
                // bignum: Python ints past 64 bits
                let n = 0n
                for (const byte of value) {
                    n = (n << 8n) | BigInt(byte)
                }
                return tag === 2 ? n : -1n - n
            }
            case TAG.tuple:
            case TAG.set:
            case TAG.frozenset:
                return value
            case TAG.namedtuple:
            case TAG.enum:
            case TAG.dataclass:
            case TAG.custom:
                return value[1]
            case TAG.registered:
                return value[2]
            case TAG.pydantic:
                return { ...value[1], ...(value[3] ?? {}) }
            case TAG.path:
            case TAG.class:
            case TAG.function:
                return value
            case TAG.ndarray: {
                const [dtype, shape, data] = value
                const array = typedArray(dtype, data)
                if (array && shape.length === 1) {
                    return array
                }
                return { dtype, shape, data: array ?? data }
            }
            case TAG.npscalar: {
                const [dtype, data] = value
                const array = typedArray(dtype, data)
                if (!array) {
                    return { dtype, data }
                }
                return typeof array[0] === "bigint" ? fromBigInt(array[0]) : array[0]
            }
            case TAG.msg: {
                const [ref, data] = value
                const message = decodeMsg(msgTypeOfRef(ref), data, ref)
                if (message !== null && typeof message === "object") {
                    try {
                        Object.defineProperty(message, MSG_REF, { value: ref, enumerable: false })
                    } catch {
                        // a frozen message just won't remember its class
                    }
                }
                return message
            }
            case TAG.dict:
                return new Map(value)
            case TAG.partial:
            case TAG.genericAlias:
            case TAG.union:
            case TAG.ellipsis:
            case TAG.literal:
                return { tag, value }
            default:
                throw new Error(`unsupported CBOR tag ${tag}`)
        }
    }
    const value = read(0)
    if (at !== bytes.byteLength) {
        throw new Error(`${bytes.byteLength - at} bytes after the CBOR value`)
    }
    return value
}

/**
 * Call module method `name` over zenoh through the gateway `client`. `args`: an array (positional), a plain object
 * (keyword arguments) or `{ args, kwargs }` via options. Resolves to the decoded return value; rejects with a
 * DimRpcError.
 * @param {any} client the zenoh-gateway client
 * @param {string} name
 * @param {unknown[] | Record<string, unknown> | undefined} args
 * `params` (the method's from `get_rpc_signatures`) converts plain objects given to message-typed parameters.
 * @param {{ kwargs?: Record<string, unknown>, timeoutMs?: number, encodeMsg: (type: string, value: unknown) => Uint8Array,
 *   decodeMsg: (type: string, bytes: Uint8Array, ref: string) => unknown, params?: any[],
 *   isMsgType?: (type: string) => boolean }} options
 */
export async function callRpc(
    client,
    name,
    args,
    { kwargs, timeoutMs = 30_000, encodeMsg, decodeMsg, params, isMsgType },
) {
    const { key } = rpcName(name)
    const isKwargs = args !== undefined && !Array.isArray(args)
    const positional = isKwargs ? [] : args ?? []
    const keywords = { ...(isKwargs ? args : {}), ...kwargs }
    const call = params ? convertBySignature(params, positional, keywords, isMsgType) : [positional, keywords]
    const payload = encodeCbor(call, encodeMsg)
    const replies = await client.get(key, { payload, timeoutMs, target: "all", consolidation: "none" })
    const reply = replies.find((reply) => !reply.error) ??
        replies.find((reply) => reply.error && String(reply.encoding).endsWith(EXCEPTION_ENCODING))
    if (!reply) {
        const why = replies.length ? `an error reply (${replies[0].encoding})` : "no reply"
        throw new DimRpcError("no_answer", `${key}: ${why} within ${timeoutMs} ms (is the module running?)`, {
            method: name,
        })
    }
    let value
    try {
        value = decodeCbor(reply.bytes, decodeMsg)
    } catch (error) {
        throw new DimRpcError("bad_reply", `${key}: can't decode the reply: ${error?.message ?? error}`, {
            method: name,
        })
    }
    if (!reply.error) {
        return value
    }
    const typeName = value?.type_name ?? "Exception"
    const remoteArgs = Array.isArray(value?.args) ? value.args : []
    throw new DimRpcError("exception", `${typeName}: ${remoteArgs.map(String).join(", ")}`, {
        method: name,
        typeName,
        typeModule: value?.type_module,
        args: remoteArgs,
        traceback: value?.traceback,
    })
}
