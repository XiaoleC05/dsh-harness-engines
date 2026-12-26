import { readFileSync, statSync, watch } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { JsonRpcLineTransport, JsonRpcResponseError } from "@deepseek-ai/dsh-sdk-protocol";
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/error.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
function getLineColFromPtr(string, ptr) {
	let lines = string.slice(0, ptr).split(/\r?\n/);
	return [lines.length, lines.pop().length + 1];
}
function makeCodeBlock(string, line, column) {
	let lines = string.split(/\r?\n/);
	let codeblock = "";
	let numberLen = (Math.log10(line + 1) | 0) + 1;
	for (let i = line - 1; i <= line + 1; i++) {
		let l = lines[i - 1];
		if (!l) continue;
		codeblock += i.toString().padEnd(numberLen, " ");
		codeblock += ":  ";
		codeblock += l;
		codeblock += "\n";
		if (i === line) {
			codeblock += " ".repeat(numberLen + column + 2);
			codeblock += "^\n";
		}
	}
	return codeblock;
}
var TomlError = class TomlError extends Error {
	line;
	column;
	codeblock;
	constructor(message, options) {
		const [line, column] = getLineColFromPtr(options.toml, options.ptr);
		const codeblock = makeCodeBlock(options.toml, line, column);
		super(`Invalid TOML document: ${message}\n\n${codeblock}`, options);
		this.line = line;
		this.column = column;
		this.codeblock = codeblock;
	}
	/** @internal */
	static x(message, ctx, ptr) {
		throw new TomlError(message, {
			toml: ctx.s,
			ptr: ptr ?? ctx.p
		});
	}
};
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/primitive.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
/** @internal */
function parseString(ctx) {
	let startPtr = ctx.p;
	let c = ctx.s.charCodeAt(ctx.p++);
	let first = c;
	let isLiteral = c === 39;
	let isMultiline = c === ctx.s.charCodeAt(ctx.p) && c === ctx.s.charCodeAt(ctx.p + 1);
	if (isMultiline) {
		if ((c = ctx.s.charCodeAt(ctx.p += 2)) === 10) ctx.p++;
		else if (c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10) ctx.p += 2;
	}
	let parsed = "";
	let sliceStart = ctx.p;
	let state = 0;
	for (; ctx.p < ctx.s.length; ctx.p++) {
		c = ctx.s.charCodeAt(ctx.p);
		if (isMultiline && (c === 10 || c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10)) state = state && 3;
		else if (c < 32 && c !== 9 || c === 127) TomlError.x("control characters are not allowed in strings", ctx);
		else if ((!state || state === 3) && c === first && (!isMultiline || ctx.s.charCodeAt(ctx.p + 1) === first && ctx.s.charCodeAt(ctx.p + 2) === first)) {
			if (isMultiline) {
				if (ctx.s.charCodeAt(ctx.p + 3) === first) ctx.p++;
				if (ctx.s.charCodeAt(ctx.p + 3) === first) ctx.p++;
			}
			if (!state) {
				let s = ctx.s.slice(sliceStart, ctx.p);
				parsed = parsed ? parsed + s : s;
			}
			ctx.p += isMultiline ? 3 : 1;
			return parsed;
		} else if (!state) {
			if (!isLiteral && c === 92) {
				parsed += ctx.s.slice(sliceStart, sliceStart = ctx.p);
				state = 1;
			}
		} else if (state === 1) if (c === 120 || c === 117 || c === 85) {
			let errPtr = ctx.p++ - 1;
			let value = 0;
			let len = c === 120 ? 2 : c === 117 ? 4 : 8;
			for (let j = 0; j < len; j++, ctx.p++) {
				let hex = ctx.s.charCodeAt(ctx.p);
				let digit = hex >= 48 && hex <= 57 ? hex - 48 : hex >= 65 && hex <= 70 ? hex - 65 + 10 : hex >= 97 && hex <= 102 ? hex - 97 + 10 : -1;
				if (digit < 0) TomlError.x("invalid non-hex character in unicode escape", ctx);
				value = value << 4 | digit;
			}
			if (value < 0 || value > 1114111 || value >= 55296 && value <= 57343) TomlError.x("invalid unicode escape", ctx, errPtr);
			parsed += String.fromCodePoint(value);
			sliceStart = ctx.p--;
			state = 0;
		} else if (isMultiline && (c === 32 || c === 9)) state = 2;
		else {
			if (c === 98) parsed += "\b";
			else if (c === 116) parsed += "	";
			else if (c === 110) parsed += "\n";
			else if (c === 102) parsed += "\f";
			else if (c === 114) parsed += "\r";
			else if (c === 101) parsed += "\x1B";
			else if (c === 34) parsed += "\"";
			else if (c === 92) parsed += "\\";
			else TomlError.x("unrecognised escape sequence", ctx);
			sliceStart = ctx.p + 1;
			state = 0;
		}
		else if (c !== 32 && c !== 9) {
			if (state === 2) TomlError.x("invalid escape: only line-ending whitespace may be escaped", ctx, sliceStart);
			state = !isLiteral && c === 92 ? 1 : 0;
			sliceStart = ctx.p;
		}
	}
	TomlError.x("unfinished string", ctx, startPtr);
}
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/date.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
let DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})?[Tt ]?(?:(\d{2}):\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|z|[-+]\d{2}:\d{2})?$/i;
var TomlDate = class TomlDate extends Date {
	#hasDate = false;
	#hasTime = false;
	#offset = null;
	constructor(date, fasttype, unsafeDelim) {
		let hasDate = true;
		let hasTime = true;
		let offset = "Z";
		let c;
		if (typeof date === "string") if (fasttype) prep: {
			if (fasttype < 3) {
				if (+date.slice(11, 13) > 23) {
					date = "";
					break prep;
				}
				if (fasttype === 2) {
					offset = null;
					date += "Z";
				} else if ((c = date.charCodeAt(date.length - 1)) !== 90 && c !== 122) offset = date.slice(date.length - 6);
				if (unsafeDelim) date = date.slice(0, 10) + "T" + date.slice(11);
			} else if (fasttype === 4) date = +date.slice(0, 2) > 23 ? "" : `0000-01-01T${date}Z`;
			hasDate = fasttype !== 4;
			hasTime = fasttype !== 3;
		}
		else {
			let match = date.match(DATE_TIME_RE);
			if (match) {
				if (!match[1]) {
					hasDate = false;
					date = `0000-01-01T${date}`;
				}
				hasTime = !!match[2];
				hasTime && date[10] === " " && (date = date.replace(" ", "T"));
				if (match[2] && +match[2] > 23) date = "";
				else {
					offset = match[3] || null;
					if (!offset && hasTime) date += "Z";
				}
			} else date = "";
		}
		super(date);
		if (!isNaN(this.getTime())) {
			this.#hasDate = hasDate;
			this.#hasTime = hasTime;
			this.#offset = offset;
		}
	}
	isDateTime() {
		return this.#hasDate && this.#hasTime;
	}
	isLocal() {
		return !this.#hasDate || !this.#hasTime || !this.#offset;
	}
	isDate() {
		return this.#hasDate && !this.#hasTime;
	}
	isTime() {
		return this.#hasTime && !this.#hasDate;
	}
	isValid() {
		return this.#hasDate || this.#hasTime;
	}
	toISOString() {
		let iso = super.toISOString();
		if (this.isDate()) return iso.slice(0, 10);
		if (this.isTime()) return iso.slice(11, 23);
		if (this.#offset === null) return iso.slice(0, -1);
		if (this.#offset === "Z" || this.#offset === "z") return iso;
		let offset = +this.#offset.slice(1, 3) * 60 + +this.#offset.slice(4, 6);
		offset = this.#offset[0] === "-" ? offset : -offset;
		return (/* @__PURE__ */ new Date(this.getTime() - offset * 6e4)).toISOString().slice(0, -1) + this.#offset;
	}
	static wrapAsOffsetDateTime(jsDate, offset = "Z") {
		let date = new TomlDate(jsDate);
		date.#offset = offset;
		return date;
	}
	static wrapAsLocalDateTime(jsDate) {
		let date = new TomlDate(jsDate);
		date.#offset = null;
		return date;
	}
	static wrapAsLocalDate(jsDate) {
		let date = new TomlDate(jsDate);
		date.#hasTime = false;
		date.#offset = null;
		return date;
	}
	static wrapAsLocalTime(jsDate) {
		let date = new TomlDate(jsDate);
		date.#hasDate = false;
		date.#offset = null;
		return date;
	}
};
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/extract.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
function isDigit(char, base = 10) {
	return base === 16 ? char > 47 && char < 58 || char > 64 && char < 71 || char > 96 && char < 103 : char > 47 && char < 48 + base;
}
function isEndOfValue(char, delim) {
	return char === 32 || char === 9 || char === 10 || char === 13 || delim && (char === delim || char === 44) || char === 35;
}
/** @internal */
function extractValue(ctx, end) {
	let errPtr = ctx.p;
	let c = ctx.s.charCodeAt(ctx.p);
	if (c === 91 || c === 123) {
		ctx.d-- || TomlError.x("document contains excessively nested structures. aborting.", ctx);
		let value = c === 91 ? parseArray(ctx) : parseInlineTable(ctx);
		ctx.d++;
		return value;
	}
	if (c === 34 || c === 39) return parseString(ctx);
	if (c === 116) {
		if (ctx.s.charCodeAt(++ctx.p) !== 114 || ctx.s.charCodeAt(++ctx.p) !== 117 || ctx.s.charCodeAt(++ctx.p) !== 101) TomlError.x("invalid value", ctx, errPtr);
		return ctx.p++, true;
	}
	if (c === 102) {
		if (ctx.s.charCodeAt(++ctx.p) !== 97 || ctx.s.charCodeAt(++ctx.p) !== 108 || ctx.s.charCodeAt(++ctx.p) !== 115 || ctx.s.charCodeAt(++ctx.p) !== 101) TomlError.x("invalid value", ctx, errPtr);
		return ctx.p++, false;
	}
	if (c === 43 || c === 45) return parseNumber(ctx, ctx.p, ctx.s.charCodeAt(++ctx.p), 44 - c, end);
	if (ctx.s.charCodeAt(ctx.p + 4) === 45 && ctx.s.charCodeAt(ctx.p + 7) === 45) return parseDate(ctx, c, end);
	if (ctx.s.charCodeAt(ctx.p + 2) === 58) return parseTime(ctx, c, end);
	return parseNumber(ctx, ctx.p, c, 0, end);
}
function parseNumber(ctx, startPtr, startChr, sign, endChr) {
	let c = startChr;
	let state = 0;
	let hasUnderscores = false;
	if (c === 105) {
		if (ctx.s.charCodeAt(++ctx.p) !== 110 || ctx.s.charCodeAt(++ctx.p) !== 102) TomlError.x("invalid value", ctx, startPtr);
		return ctx.p++, (sign || 1) / 0;
	}
	if (c === 110) {
		if (ctx.s.charCodeAt(++ctx.p) !== 97 || ctx.s.charCodeAt(++ctx.p) !== 110) TomlError.x("invalid value", ctx, startPtr);
		return ctx.p++, NaN;
	}
	if (c === 48) {
		if (++ctx.p >= ctx.s.length || isEndOfValue(c = ctx.s.charCodeAt(ctx.p), endChr)) return ctx.bi === true ? 0n : 0;
		if (!sign) {
			if (c === 120) return parseIntegerBaseN(ctx, startPtr, 16, endChr);
			else if (c === 98) return parseIntegerBaseN(ctx, startPtr, 2, endChr);
			else if (c === 111) return parseIntegerBaseN(ctx, startPtr, 8, endChr);
		}
		if (c === 46) state = 2;
		else if (c === 101 || c === 69) state = 4;
		else TomlError.x("illegal leading zero", ctx, startPtr);
	} else if (!isDigit(c)) TomlError.x("invalid value", ctx, startPtr);
	while (++ctx.p < ctx.s.length && (c = ctx.s.charCodeAt(ctx.p), !isEndOfValue(c, endChr))) {
		if (!state) state = 1;
		if (c === 95) {
			if (!(state & 1)) TomlError.x("illegal underscore", ctx);
			state += 11;
			hasUnderscores = true;
		} else if (state === 1 && c === 46) state = 2;
		else if ((state === 1 || state === 3) && (c === 101 || c === 69)) state = 4;
		else if (state === 4 && (c === 43 || c === 45)) {} else if (!isDigit(c)) TomlError.x(`illegal character in numeric literal`, ctx);
		else if (state > 9) state -= 11;
		else if (!(state & 1)) state++;
	}
	if (!state) {
		let val = (startChr - 48) * (sign || 1);
		return ctx.bi === true ? BigInt(val) : val;
	}
	if (!(state & 1)) TomlError.x("unfinished numeric value", ctx, startPtr);
	let str = ctx.s.slice(startPtr, ctx.p);
	if (hasUnderscores) str = str.replaceAll("_", "");
	return state > 1 ? parseFloat(str) : parseInteger(ctx, str, 10, startPtr);
}
function parseIntegerBaseN(ctx, startPtr, base, endChr) {
	let c, underscore = 1;
	while (++ctx.p < ctx.s.length && (c = ctx.s.charCodeAt(ctx.p), !isEndOfValue(c, endChr))) if (c === 95) {
		if (underscore & 1) TomlError.x("illegal underscore", ctx);
		underscore = 3;
	} else if (!isDigit(c, base)) TomlError.x(`illegal character in numeric literal`, ctx);
	else if (underscore & 1) underscore--;
	if (underscore & 1) TomlError.x("unfinished numeric value", ctx);
	let str = ctx.s.slice(startPtr + 2, ctx.p);
	if (underscore) str = str.replaceAll("_", "");
	return parseInteger(ctx, str, base, startPtr);
}
function parseInteger(ctx, str, base, startPtr) {
	if (ctx.bi !== true) int: {
		let val = parseInt(str, base);
		if (!Number.isSafeInteger(val)) {
			if (ctx.bi) break int;
			TomlError.x("integer value cannot be represented losslessly", ctx, startPtr);
		}
		return val;
	}
	return base === 10 ? BigInt(str) : BigInt((base === 2 ? "0b" : base === 8 ? "0o" : "0x") + str);
}
function parseDate(ctx, c, endChr) {
	let startPtr = ctx.p++, unsafeSeparator;
	if (!isDigit(c) || !isDigit(ctx.s.charCodeAt(ctx.p++)) || !isDigit(ctx.s.charCodeAt(ctx.p++)) || !isDigit(ctx.s.charCodeAt(ctx.p++))) return parseNumber(ctx, ctx.p = startPtr, c, 0, endChr);
	ctx.p += 5;
	if (!isDigit(ctx.s.charCodeAt(ctx.p++))) TomlError.x("invalid date-time: date part is malformed", ctx, startPtr);
	if (ctx.p >= ctx.s.length || ((c = ctx.s.charCodeAt(ctx.p)) !== 32 || (unsafeSeparator = true, !isDigit(ctx.s.charCodeAt(ctx.p + 1)))) && c !== 84 && c !== 116) return readDate(ctx, ctx.s.slice(startPtr, ctx.p), 3, false, startPtr);
	if (ctx.s.charCodeAt(ctx.p += 3) !== 58) TomlError.x("invalid date-time: time part is malformed", ctx, startPtr);
	if (ctx.s.charCodeAt(ctx.p += 3) === 58) ctx.p += 3;
	if (ctx.s.charCodeAt(ctx.p) === 46) while (isDigit(ctx.s.charCodeAt(++ctx.p)));
	if (c = ctx.s.charCodeAt(ctx.p)) {
		if (c === 90 || c === 122) return readDate(ctx, ctx.s.slice(startPtr, ++ctx.p), 1, unsafeSeparator, startPtr, "[+00:00]");
		if (c === 43 || c === 45) return readDate(ctx, ctx.s.slice(startPtr, ctx.p += 6), 1, unsafeSeparator, startPtr, !ctx.ld && "[" + ctx.s.slice(ctx.p - 6, ctx.p) + "]");
	}
	return readDate(ctx, ctx.s.slice(startPtr, ctx.p), 2, unsafeSeparator, startPtr);
}
function parseTime(ctx, c, endChr) {
	let start = ctx.p;
	if (!isDigit(c) || !isDigit(ctx.s.charCodeAt(++ctx.p))) return parseNumber(ctx, --ctx.p, c, 0, endChr);
	if (ctx.s.charCodeAt(ctx.p += 4) === 58) ctx.p += 3;
	if (ctx.s.charCodeAt(ctx.p) === 46) while (isDigit(ctx.s.charCodeAt(++ctx.p)));
	return readDate(ctx, ctx.s.slice(start, ctx.p), 4, false, start);
}
function readDate(ctx, str, type, unsafeDelim, errPtr, temporalSuffix) {
	if (ctx.ld) {
		let date = new TomlDate(str, type, unsafeDelim);
		if (!date.isValid()) TomlError.x("invalid date", ctx, errPtr);
		return date;
	}
	try {
		if (temporalSuffix) str += temporalSuffix;
		switch (type) {
			case 1: return Temporal.ZonedDateTime.from(str);
			case 2: return Temporal.PlainDateTime.from(str);
			case 3: return Temporal.PlainDate.from(str);
			case 4: return Temporal.PlainTime.from(str);
		}
	} catch (e) {
		TomlError.x(e instanceof Error ? e.message : "" + e, ctx, errPtr);
	}
}
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/util.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
/** @internal */
function skipComment(ctx) {
	for (; ctx.p < ctx.s.length; ctx.p++) {
		let c = ctx.s.charCodeAt(ctx.p);
		if (c === 10) break;
		if (c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10) {
			ctx.p++;
			break;
		}
		if (c < 32 && c !== 9 || c === 127) TomlError.x("control characters are not allowed in comments", ctx);
	}
}
/** @internal */
function skipVoid(ctx, banNewLines, banComments) {
	let c;
	while (ctx.p < ctx.s.length) {
		while (ctx.p < ctx.s.length && ((c = ctx.s.charCodeAt(ctx.p)) === 32 || c === 9 || !banNewLines && (c === 10 || c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10))) ctx.p++;
		if (banComments || c !== 35) break;
		skipComment(ctx);
	}
}
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/struct.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
/** @internal */
function parseKey(ctx, end = 61) {
	let startPtr;
	let state = 0;
	let parsed = [];
	let sliceStart;
	let c = ctx.s.charCodeAt(startPtr = ctx.p);
	do
		if (c === end) {
			if (!state) TomlError.x("unexpected end of key", ctx);
			if (state === 1) parsed.push(ctx.s.slice(sliceStart, ctx.p));
			return ctx.p++, parsed;
		} else if (c === 46) {
			if (!state) TomlError.x("illegal empty bare key", ctx);
			if (state === 1) parsed.push(ctx.s.slice(sliceStart, ctx.p));
			state = 0;
		} else if (!state && (c === 34 || c === 39)) {
			if (c === ctx.s.charCodeAt(ctx.p + 1) && c === ctx.s.charCodeAt(ctx.p + 2)) TomlError.x("illegal quoted key: multiline strings are not allowed", ctx);
			parsed.push(parseString(ctx));
			state = 2;
			ctx.p--;
		} else if (c === 32 || c === 9) {
			if (state === 1) {
				parsed.push(ctx.s.slice(sliceStart, ctx.p));
				state = 2;
			}
		} else if (state === 2 || c < 48 && c !== 45 || c > 57 && c < 65 || c > 90 && c < 97 && c !== 95 || c > 122) TomlError.x("illegal character in key", ctx);
		else if (!state) {
			state = 1;
			sliceStart = ctx.p;
		}
	while (c = ctx.s.charCodeAt(++ctx.p));
	TomlError.x("incomplete key-value: cannot find end of key", ctx, startPtr);
}
/** @internal */
function parseInlineTable(ctx) {
	let startPtr = ctx.p++;
	let res = Object.create(null);
	let seen = /* @__PURE__ */ new Set();
	let c;
	while (ctx.p < ctx.s.length) {
		skipVoid(ctx);
		if ((c = ctx.s.charCodeAt(ctx.p)) === 125) {
			ctx.p++;
			return res;
		}
		let k;
		let t = res;
		let hasOwn = false;
		let errPtr = ctx.p;
		let key = parseKey(ctx);
		for (let i = 0; i < key.length; i++) {
			if (i) t = hasOwn ? t[k] : t[k] = Object.create(null);
			k = key[i];
			if ((hasOwn = Object.hasOwn(t, k)) && (typeof t[k] !== "object" || seen.has(t[k]))) TomlError.x("trying to redefine an already defined value", ctx, errPtr);
			let unsafe = k === "__proto__";
			if (ctx.uk && (unsafe || k === "constructor")) {
				t = ctx.uk !== 1 && TomlError.x("document contains an unsafe property", ctx, errPtr);
				break;
			}
			if (!hasOwn && unsafe) Object.defineProperty(t, k, {
				enumerable: true,
				configurable: true,
				writable: true
			});
		}
		if (hasOwn) TomlError.x("trying to redefine an already defined value", ctx, errPtr);
		skipVoid(ctx, true, true);
		let value = extractValue(ctx, 125);
		if (t && typeof (t[k] = value) === "object") seen.add(value);
		skipVoid(ctx);
		if ((c = ctx.s.charCodeAt(ctx.p++)) === 125) return res;
		if (c !== 44) TomlError.x("expected comma or end of structure", ctx, ctx.p - 1);
	}
	TomlError.x("unfinished table", ctx, startPtr);
}
/** @internal */
function parseArray(ctx) {
	let startPtr = ctx.p++;
	let res = [];
	let c;
	while (ctx.p < ctx.s.length) {
		skipVoid(ctx);
		if ((c = ctx.s.charCodeAt(ctx.p)) === 93) {
			ctx.p++;
			return res;
		}
		res.push(extractValue(ctx, 93));
		skipVoid(ctx);
		if ((c = ctx.s.charCodeAt(ctx.p++)) === 93) return res;
		if (c !== 44) TomlError.x("expected comma or end of structure", ctx, ctx.p - 1);
	}
	TomlError.x("unfinished array", ctx, startPtr);
}
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/parse.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
function peekTable(ctx, key, table, meta, type) {
	let t = table;
	let m = meta;
	let k;
	let hasOwn = false;
	let state;
	for (let i = 0; i < key.length; i++) {
		if (i) {
			t = hasOwn ? t[k] : t[k] = Object.create(null);
			m = (state = m[k]).c;
			if (type === 0 && (state.t === 1 || state.t === 2)) return null;
			if (state.t === 2) {
				let l = t.length - 1;
				t = t[l];
				m = m[l].c;
			}
		}
		k = key[i];
		if ((hasOwn = Object.hasOwn(t, k)) && m[k]?.t === 0 && m[k]?.d) return null;
		if (!hasOwn) {
			let unsafe = k === "__proto__";
			if (ctx.uk && (unsafe || k === "constructor")) return false;
			if (unsafe) {
				Object.defineProperty(t, k, {
					enumerable: true,
					configurable: true,
					writable: true
				});
				Object.defineProperty(m, k, {
					enumerable: true,
					configurable: true,
					writable: true
				});
			}
			m[k] = {
				t: i < key.length - 1 && type === 2 ? 3 : type,
				d: false,
				i: 0,
				c: Object.create(null)
			};
		}
	}
	state = m[k];
	if (state.t !== type && !(type === 1 && state.t === 3)) return null;
	if (type === 2) {
		if (!state.d) {
			state.d = true;
			t[k] = [];
		}
		t[k].push(t = Object.create(null));
		state.c[state.i++] = state = {
			t: 1,
			d: false,
			i: 0,
			c: Object.create(null)
		};
	}
	if (state.d) return null;
	state.d = true;
	if (type === 1) t = hasOwn ? t[k] : t[k] = Object.create(null);
	else if (type === 0 && hasOwn) return null;
	return [
		k,
		t,
		state.c
	];
}
function validateTablePeek(ctx, peek, ptr) {
	if (peek === null || ctx.uk === 2) TomlError.x(peek === null ? "trying to redefine an already defined table or value" : "document contains an unsafe property", ctx, ptr);
}
function parse(toml, options = {}) {
	let ctx = {
		s: toml,
		p: 0,
		d: options.maxDepth ?? 1e3,
		bi: options.integersAsBigInt ?? false,
		ld: options.useLegacyDate ?? true,
		uk: options.unsafeKeyBehaviour === "throw" ? 2 : options.unsafeKeyBehaviour === "drop" ? 1 : 0
	};
	let res = Object.create(null);
	let meta = Object.create(null);
	let tmp;
	let skipping = false;
	let tbl = res;
	let m = meta;
	if (toml.charCodeAt(0) === 65279) ctx.p++;
	skipVoid(ctx);
	while (ctx.p < toml.length) {
		if (toml.charCodeAt(ctx.p) === 91) {
			let isTableArray = toml.charCodeAt(++ctx.p) === 91;
			tmp = ctx.p += +isTableArray;
			skipping = false;
			let k = parseKey(ctx, 93);
			if (isTableArray) {
				if (toml.charCodeAt(ctx.p) !== 93) TomlError.x("expected end of table array declaration", ctx);
				ctx.p++;
			}
			let p = peekTable(ctx, k, res, meta, isTableArray ? 2 : 1);
			if (!p) {
				validateTablePeek(ctx, p, tmp);
				skipping = true;
			} else {
				m = p[2];
				tbl = p[1];
			}
		} else {
			tmp = ctx.p;
			let p = peekTable(ctx, parseKey(ctx), tbl, m, 0);
			if (!p && !skipping) validateTablePeek(ctx, p, tmp);
			skipVoid(ctx, true, true);
			let v = extractValue(ctx, void 0);
			if (p && !skipping) p[1][p[0]] = v;
		}
		skipVoid(ctx, true);
		if (ctx.p < toml.length && (tmp = toml.charCodeAt(ctx.p)) !== 10 && (tmp !== 13 || toml.charCodeAt(ctx.p + 1) !== 10)) TomlError.x("each key-value declaration must be followed by an end-of-line", ctx);
		skipVoid(ctx);
	}
	return res;
}
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
"".isWellFormed;
//#endregion
//#region ../../../node_modules/.pnpm/smol-toml@1.9.0/node_modules/smol-toml/dist/index.js
/*!
* Copyright (c) Squirrel Chat et al., All rights reserved.
* SPDX-License-Identifier: BSD-3-Clause
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions are met:
*
* 1. Redistributions of source code must retain the above copyright notice, this
*    list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright notice,
*    this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
* 3. Neither the name of the copyright holder nor the names of its contributors
*    may be used to endorse or promote products derived from this software without
*    specific prior written permission.
*
* THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
* ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
* WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
* DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
* FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
* DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
* SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
* CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
* OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
* OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
//#endregion
//#region lib/types/config-model.js
/**
* Read only model metadata from Codex settings and model catalogs. Never retain
* the raw TOML (provider credentials) or catalog prompts in the file cache.
* @module
*/
const configs = /* @__PURE__ */ new Map();
const catalogs = /* @__PURE__ */ new Map();
function invalidateCodexConfig(file) {
	for (const cache of [configs, catalogs]) if (file === void 0) cache.clear();
	else cache.delete(file);
}
function readCached(file, cache, decode) {
	try {
		const { mtimeMs, size } = statSync(file);
		const cached = cache.get(file);
		if (cached !== void 0 && cached.mtimeMs === mtimeMs && cached.size === size) return cached.value;
		const value = decode(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
		if (cache.size >= 8) {
			const oldest = cache.keys().next();
			if (!oldest.done) cache.delete(oldest.value);
		}
		cache.set(file, {
			mtimeMs,
			size,
			value
		});
		return value;
	} catch {
		cache.delete(file);
		return;
	}
}
function record$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value) {
	if (typeof value !== "string") return void 0;
	return value.trim() || void 0;
}
function positiveNumber(value) {
	const number = typeof value === "string" && /^[1-9](?:_?\d)*$/u.test(value) ? Number(value.replaceAll("_", "")) : value;
	return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : void 0;
}
function configModel(settings) {
	const id = text(settings.model);
	if (id === void 0) return void 0;
	const contextWindow = positiveNumber(settings.model_context_window);
	const effort = text(settings.model_reasoning_effort);
	return {
		id,
		...contextWindow === void 0 ? {} : { contextWindow },
		...effort === void 0 ? {} : { effort }
	};
}
function configModels(source) {
	let settings;
	try {
		settings = parse(source);
	} catch (error) {
		const quoted = source.replace(/^([ \t]*model[ \t]*=[ \t]*)([a-zA-Z][\w./:-]*)(?=[ \t]*(?:#|$))/gmu, "$1\"$2\"");
		if (source === quoted) throw error;
		settings = parse(quoted);
	}
	const profiles = record$1(settings.profiles) ? settings.profiles : {};
	const selected = text(settings.profile);
	const active = selected === void 0 ? void 0 : profiles[selected];
	const primary = configModel(record$1(active) ? {
		...settings,
		...active
	} : settings);
	const catalogFile = (record$1(active) ? text(active.model_catalog_json) : void 0) ?? text(settings.model_catalog_json);
	const models = /* @__PURE__ */ new Map();
	for (const candidate of [
		primary,
		configModel(settings),
		...Object.values(profiles).filter(record$1).map(configModel)
	]) if (candidate && !models.has(candidate.id)) models.set(candidate.id, candidate);
	return {
		models,
		...primary && { primary },
		...catalogFile && { catalogFile }
	};
}
function readCodexModels(file) {
	return readCached(file, configs, (source) => {
		const found = configModels(source);
		return found.catalogFile ? {
			...found,
			catalogFile: resolve(dirname(file), found.catalogFile)
		} : found;
	});
}
function catalogEntries(value) {
	const models = record$1(value) ? value.models : value;
	const entries = /* @__PURE__ */ new Map();
	if (!Array.isArray(models)) return entries;
	for (const row of models) {
		if (!record$1(row)) continue;
		const id = text(row.slug) ?? text(row.id);
		if (id === void 0 || entries.has(id)) continue;
		const name = text(row.display_name) ?? text(row.name);
		const efforts = [];
		if (Array.isArray(row.supported_reasoning_levels)) for (const level of row.supported_reasoning_levels) {
			const effort = record$1(level) ? text(level.effort) : void 0;
			if (effort && !efforts.includes(effort)) efforts.push(effort);
		}
		const preferred = text(row.default_reasoning_level);
		const contextWindow = Math.max(positiveNumber(row.context_window) ?? 0, positiveNumber(row.max_context_window) ?? 0);
		const inputModalities = Array.isArray(row.input_modalities) ? row.input_modalities.filter((input) => input === "text" || input === "image") : [];
		entries.set(id, {
			efforts,
			hidden: row.visibility === "hide" || row.visibility === "hidden" || row.hidden === true,
			...name && { name },
			...preferred && efforts.includes(preferred) && { defaultEffort: preferred },
			...contextWindow > 0 && { contextWindow },
			...inputModalities.length > 0 && { inputModalities }
		});
	}
	return entries;
}
function readCodexCatalog(file) {
	return readCached(file, catalogs, (source) => catalogEntries(JSON.parse(source)));
}
//#endregion
//#region lib/types/narrative.js
/**
* Protocol-order process semantics of one Codex turn.
*
* Codex app-server 0.180 has no public per-model-request notification (its only response-usage
* notification is the internal `rawResponse/completed`). This module closes a step only on a boundary
* it can prove from the public item lifecycle: reasoning or agent-message content starting after the
* current request already produced tool activity that has fully settled. A model response finishes
* streaming prose before its tools execute, and the next request begins only after every tool of the
* previous one reported a terminal state. A new request that opens directly with another tool call is
* indistinguishable from a sequestered sibling tool call, so it is deliberately not guessed; the host
* still groups it from tool observations and turn completion.
* @module
*/
/**
* Map one protocol `MessagePhase` (`commentary | partial_answer | final_answer`, or absent/null for
* legacy and inconsistent providers) to the harness text phase. Only explicit commentary is narration,
* and only an explicit final answer is asserted as `answer`; partial answers and unknown phases stay
* visible text without over-claiming the trailing answer.
* @param value - raw `item.phase` from a Codex agent-message item.
* @returns the phase to attach to the text event, or undefined to leave the text unclassified.
*/
function codexTextPhase(value) {
	if (value === "commentary") return "commentary";
	if (value === "final_answer") return "answer";
}
function freshRound(at) {
	return {
		startedAt: at,
		tools: /* @__PURE__ */ new Set(),
		openTools: /* @__PURE__ */ new Set(),
		sawOutput: false
	};
}
/** Tracks the internal model requests of one Codex turn and emits their `step` statistics. */
var CodexTurnNarrative = class {
	now;
	round;
	finished = false;
	/**
	* @param now - clock used for observation timestamps.
	*/
	constructor(now = Date.now) {
		this.now = now;
		this.round = freshRound(now());
	}
	/**
	* Reasoning or agent-message content is about to be emitted. When the current request already
	* produced tool activity that fully settled, this content can only belong to the next request: close
	* the previous request with `closed: true` and open a fresh round. Empty or ignored item starts must
	* not call this, so a closed round is always followed by real content.
	* @param at - observation time of the content.
	* @returns the step event to emit before that content, if any.
	*/
	output(at = this.now()) {
		if (this.finished) return [];
		const round = this.round;
		let steps = [];
		if (round.tools.size > 0 && round.openTools.size === 0) {
			steps = [{
				kind: "step",
				completedAt: at,
				startedAt: round.startedAt,
				...round.firstTokenAt === void 0 ? {} : { firstTokenAt: round.firstTokenAt },
				closed: true
			}];
			this.round = freshRound(at);
		}
		this.round.sawOutput = true;
		this.round.firstTokenAt ??= at;
		return steps;
	}
	/**
	* One tool-like item of the current request started: a visible tool call or an invisible collab call.
	* @param id - item id within the turn.
	*/
	toolStart(id) {
		if (this.finished || id.length === 0) return;
		this.round.tools.add(id);
		this.round.openTools.add(id);
	}
	/**
	* One tool-like item reached a terminal state. A completion observed without its start still counts
	* as one settled call of this request.
	* @param id - item id within the turn.
	*/
	toolSettle(id) {
		if (this.finished || id.length === 0) return;
		this.round.tools.add(id);
		this.round.openTools.delete(id);
	}
	/**
	* Settle the turn's last request with a plain statistics record. Never `closed: true`: the host closes
	* its native step from the turn outcome, and a closed record here would turn the final answer into an
	* intermediate step.
	* @param at - turn settlement time.
	* @returns the final statistics record, or undefined when the turn produced nothing observable.
	*/
	finish(at = this.now()) {
		if (this.finished) return void 0;
		this.finished = true;
		const round = this.round;
		if (!round.sawOutput && round.tools.size === 0) return void 0;
		return {
			kind: "step",
			completedAt: at,
			startedAt: round.startedAt,
			...round.firstTokenAt === void 0 ? {} : { firstTokenAt: round.firstTokenAt }
		};
	}
};
//#endregion
//#region lib/types/tool-details.js
/** Structured facts from Codex app-server tool items. Never includes prompts, reasoning, or agent replies. */
function asRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function nonEmpty(value) {
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
function finiteNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function clipped(value, max) {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
function errorText(value) {
	if (typeof value === "string" && value.trim()) return value.trim();
	const record = asRecord(value);
	if (!record) return void 0;
	for (const key of [
		"message",
		"error",
		"detail"
	]) {
		const text = nonEmpty(record[key])?.trim();
		if (text) return text;
	}
}
function mergeInput(previous, additions) {
	const input = { ...asRecord(previous) };
	for (const [key, value] of Object.entries(additions)) if (value !== void 0) input[key] = value;
	return Object.keys(input).length > 0 ? input : void 0;
}
const OMIT_BINARY = (length) => `[内嵌二进制数据已省略 ${length} 字符]`;
const DATA_URL_HEADER = /^data:(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)?(?:;[a-z0-9!#$&^_.+-]+(?:=[a-z0-9!#$&^_.+-]+)?)*,/iu;
const DATA_URL_MARKER = /data:/giu;
const SANITIZE_DEPTH = 20;
const SANITIZE_ITEMS = 500;
const SANITIZE_NODES = 4e3;
const SANITIZE_STRING = 32e3;
const SANITIZE_CHARS = 96e3;
function isDataUrlPayloadChar(code) {
	return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 43 || code === 47 || code === 61 || code === 37 || code === 95 || code === 46 || code === 126 || code === 58 || code === 64 || code === 33 || code === 36 || code === 38 || code === 42 || code === 59 || code === 45;
}
/** Replace embedded data URLs with a length-only placeholder, keeping surrounding text and ordinary https links. */
function redactDataUrls(value) {
	if (/^data:/iu.test(value.trimStart())) {
		if (DATA_URL_HEADER.test(value.trimStart().slice(0, 512))) return OMIT_BINARY(value.length);
	}
	let output = "";
	let last = 0;
	DATA_URL_MARKER.lastIndex = 0;
	for (let match = DATA_URL_MARKER.exec(value); match !== null; match = DATA_URL_MARKER.exec(value)) {
		const found = match.index;
		if (found > 0 && /[A-Za-z0-9_-]/u.test(value[found - 1])) continue;
		const header = DATA_URL_HEADER.exec(value.slice(found, found + 512));
		if (header === null) continue;
		const payloadStart = found + header[0].length;
		let end = payloadStart;
		while (end < value.length && isDataUrlPayloadChar(value.charCodeAt(end))) end += 1;
		if (end === payloadStart) continue;
		output += value.slice(last, found) + OMIT_BINARY(end - found);
		last = end;
		DATA_URL_MARKER.lastIndex = end;
	}
	return last === 0 ? value : output + value.slice(last);
}
function sanitizeString(value, state) {
	let text = redactDataUrls(value);
	if (text.length > SANITIZE_STRING) text = `${text.slice(0, SANITIZE_STRING)}…[已截断，共 ${value.length} 字符]`;
	const remaining = Math.max(0, SANITIZE_CHARS - state.chars);
	if (text.length > remaining) text = remaining > 60 ? `${text.slice(0, remaining - 30)}…[内容过大已截断，共 ${value.length} 字符]` : "[内容过大已截断]";
	state.chars += text.length;
	return text;
}
function sanitizeValue(value, depth, state, insideResource) {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
	if (typeof value === "bigint") return value.toString().slice(0, 100);
	if (typeof value === "string") return sanitizeString(value, state);
	if (typeof value !== "object" || value === void 0) return void 0;
	if (depth >= SANITIZE_DEPTH) return "[嵌套过深已省略]";
	if (state.seen.has(value)) return "[循环引用已省略]";
	if (state.nodes >= SANITIZE_NODES) return "[内容过大已省略]";
	state.nodes += 1;
	state.seen.add(value);
	try {
		if (Array.isArray(value)) {
			const out = [];
			const limit = Math.min(value.length, SANITIZE_ITEMS);
			for (let index = 0; index < limit; index += 1) {
				if (state.nodes >= SANITIZE_NODES) {
					out.push("[内容过大已省略]");
					break;
				}
				const cleaned = sanitizeValue(value[index], depth + 1, state, false);
				out.push(cleaned === void 0 ? null : cleaned);
			}
			if (value.length > limit) out.push(`…[其余 ${value.length - limit} 项已省略]`);
			return out;
		}
		const source = value;
		const out = {};
		const keys = Object.keys(source);
		const type = source.type;
		const resource = insideResource || type === "resource";
		const binaryBlock = type === "image" || type === "audio" || type === "inputImage" || type === "inputAudio";
		for (const key of keys.slice(0, SANITIZE_ITEMS)) {
			if (state.nodes >= SANITIZE_NODES) {
				out["…"] = "[内容过大已省略]";
				break;
			}
			let raw;
			try {
				raw = source[key];
			} catch {
				out[key] = "[无法读取]";
				continue;
			}
			if (raw === void 0 || typeof raw === "function" || typeof raw === "symbol") continue;
			let cleaned;
			if (typeof raw === "string" && (binaryBlock && (key === "data" || key === "blob") || resource && key === "blob")) cleaned = OMIT_BINARY(raw.length);
			else cleaned = sanitizeValue(raw, depth + 1, state, key === "resource" && type === "resource");
			if (cleaned === void 0) continue;
			Object.defineProperty(out, key, {
				value: cleaned,
				enumerable: true,
				writable: true,
				configurable: true
			});
		}
		if (keys.length > SANITIZE_ITEMS) out["…"] = `[其余 ${keys.length - SANITIZE_ITEMS} 项已省略]`;
		return out;
	} finally {
		state.seen.delete(value);
	}
}
/** Copy JSON-like data with binary payloads redacted and size/depth/cycle bounds applied. */
function sanitizeStructured(value) {
	return sanitizeValue(value, 0, {
		seen: /* @__PURE__ */ new WeakSet(),
		chars: 0,
		nodes: 0
	}, false);
}
/** Keep the adapter's original status semantics; only dynamic tool calls add an explicit failure flag. */
function toolStatus(item, finished) {
	if (!finished) return "in_progress";
	if (item.status === "failed" || item.status === "declined") return "failed";
	if (item.type === "dynamicToolCall" && item.success === false) return "failed";
	return "completed";
}
function failureMessage(item, output, fallback) {
	return clipped(errorText(item.error) ?? (item.status === "declined" ? fallback.replace(/失败$/u, "被拒绝") : void 0) ?? (typeof output === "string" && output.trim() ? output.trim() : void 0) ?? fallback, 500);
}
function commandDetail(item, finished, previous) {
	const additions = {};
	if (typeof item.command === "string") additions.command = item.command;
	if (typeof item.cwd === "string") additions.cwd = item.cwd;
	const input = mergeInput(previous?.input, additions);
	const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : previous?.output;
	const exitCode = finiteNumber(item.exitCode) ?? previous?.exitCode;
	const error = toolStatus(item, finished) === "failed" ? failureMessage(item, output, "命令执行失败") : void 0;
	return {
		name: "commandExecution",
		...input === void 0 ? {} : { input },
		...output === void 0 ? {} : { output },
		...exitCode === void 0 ? {} : { exitCode },
		...error === void 0 ? {} : { error }
	};
}
/** Rebuild the old and new sides of one unified diff. Headers are ignored; hunk bodies carry the content. */
function parseUnifiedDiff(diff) {
	const lines = diff.split(/\r?\n/u);
	if (lines.at(-1) === "") lines.pop();
	const oldLines = [];
	const newLines = [];
	let inHunk = false;
	for (const raw of lines) {
		if (raw.startsWith("@@")) {
			inHunk = true;
			continue;
		}
		if (!inHunk) {
			if (raw === "" || raw.startsWith("+++ ") || raw.startsWith("--- ") || raw.startsWith("diff ") || raw.startsWith("index ") || raw.startsWith("new file") || raw.startsWith("deleted file") || raw.startsWith("similarity ") || raw.startsWith("rename ") || raw.startsWith("old mode") || raw.startsWith("new mode")) continue;
			if (!raw.startsWith("+") && !raw.startsWith("-") && !raw.startsWith(" ")) continue;
			inHunk = true;
		}
		if (raw.startsWith("diff ") || raw.startsWith("index ") || raw.startsWith("new file mode") || raw.startsWith("deleted file mode")) {
			inHunk = false;
			continue;
		}
		if (raw.startsWith("\\")) continue;
		if (raw === "") {
			oldLines.push("");
			newLines.push("");
			continue;
		}
		if (raw.startsWith("+")) {
			newLines.push(raw.slice(1));
			continue;
		}
		if (raw.startsWith("-")) {
			oldLines.push(raw.slice(1));
			continue;
		}
		if (raw.startsWith(" ")) {
			const line = raw.slice(1);
			oldLines.push(line);
			newLines.push(line);
			continue;
		}
		inHunk = false;
	}
	return oldLines.length > 0 || newLines.length > 0 ? {
		oldLines,
		newLines
	} : void 0;
}
function changeKind(value) {
	if (typeof value === "string" && value.length > 0) return value;
	return nonEmpty(asRecord(value)?.type) ?? "update";
}
function fileChangeDetail(item, finished, previous) {
	const changes = [];
	if (Array.isArray(item.changes)) for (const entry of item.changes) {
		const change = asRecord(entry);
		const path = nonEmpty(change?.path);
		if (!change || path === void 0) continue;
		const kindRecord = asRecord(change.kind);
		const movePath = nonEmpty(change.move_path) ?? nonEmpty(change.movePath) ?? nonEmpty(kindRecord?.move_path) ?? nonEmpty(kindRecord?.movePath);
		const diff = typeof change.diff === "string" && change.diff.length > 0 ? change.diff : void 0;
		changes.push({
			path,
			kind: changeKind(change.kind),
			...movePath === void 0 ? {} : { movePath },
			...diff === void 0 ? {} : { diff }
		});
	}
	const error = toolStatus(item, finished) === "failed" ? failureMessage(item, void 0, "文件修改失败") : void 0;
	if (changes.length === 0) {
		if (previous !== void 0) return error === void 0 ? previous : {
			...previous,
			error
		};
		return {
			name: "fileChange",
			...error === void 0 ? {} : { error }
		};
	}
	const diffs = [];
	for (const change of changes) {
		if (change.diff === void 0) continue;
		const parsed = parseUnifiedDiff(change.diff);
		if (parsed === void 0) continue;
		if (change.kind === "add") {
			if (parsed.newLines.length > 0) diffs.push({
				path: change.path,
				oldText: null,
				newText: parsed.newLines.join("\n")
			});
			continue;
		}
		if (change.kind === "delete") {
			if (parsed.oldLines.length > 0) diffs.push({
				path: change.path,
				oldText: parsed.oldLines.join("\n"),
				newText: ""
			});
			continue;
		}
		if (parsed.oldLines.length === 0 && parsed.newLines.length === 0) continue;
		diffs.push({
			path: change.path,
			oldText: parsed.oldLines.join("\n"),
			newText: parsed.newLines.join("\n")
		});
	}
	const summary = changes.map((change) => ({
		path: change.path,
		kind: change.kind,
		...change.movePath === void 0 ? {} : { movePath: change.movePath }
	}));
	const rawChanges = changes.map((change) => ({
		path: change.path,
		kind: change.kind,
		...change.movePath === void 0 ? {} : { movePath: change.movePath },
		...change.diff === void 0 ? {} : { diff: change.diff }
	}));
	const locations = changes.map((change) => ({ path: change.path }));
	return {
		name: "fileChange",
		input: { changes: summary },
		rawOutput: { changes: rawChanges },
		...diffs.length > 0 ? { diffs } : {},
		locations,
		...error === void 0 ? {} : { error }
	};
}
function mcpResultText(result) {
	if (typeof result === "string") return result;
	try {
		const text = JSON.stringify(result, null, 2);
		return typeof text === "string" ? text : void 0;
	} catch {
		return String(result);
	}
}
function mcpDetail(item, finished, previous) {
	const name = [nonEmpty(item.server), nonEmpty(item.tool)].filter((part) => part !== void 0).join(".") || "MCP";
	const additions = {};
	if (typeof item.server === "string") additions.server = item.server;
	if (typeof item.tool === "string") additions.tool = item.tool;
	if (item.arguments !== void 0) additions.arguments = sanitizeStructured(item.arguments);
	const input = mergeInput(previous?.input, additions);
	const raw = { ...asRecord(previous?.rawOutput) ?? {} };
	const hasResult = item.result !== void 0 && item.result !== null;
	const result = hasResult ? sanitizeStructured(item.result) : void 0;
	if (hasResult) raw.result = result;
	const sanitizedError = item.error !== void 0 && item.error !== null ? sanitizeStructured(item.error) : void 0;
	if (sanitizedError !== void 0) raw.error = sanitizedError;
	const durationMs = finiteNumber(item.durationMs);
	if (durationMs !== void 0) raw.durationMs = durationMs;
	if (typeof item.status === "string") raw.status = item.status;
	const rawOutput = Object.keys(raw).length > 0 ? raw : void 0;
	const resultText = hasResult ? mcpResultText(result) : void 0;
	const errorMessage = errorText(sanitizedError);
	const output = resultText ?? (errorMessage === void 0 ? previous?.output : errorMessage);
	const boundedOutput = output === void 0 ? void 0 : clipped(output, 32e3);
	const error = toolStatus(item, finished) === "failed" ? clipped(errorMessage ?? (typeof boundedOutput === "string" && boundedOutput.trim() ? boundedOutput.trim() : item.status === "declined" ? "MCP 工具调用被拒绝" : "MCP 工具调用失败"), 500) : void 0;
	return {
		name,
		...input === void 0 ? {} : { input },
		...boundedOutput === void 0 ? {} : { output: boundedOutput },
		...rawOutput === void 0 ? {} : { rawOutput },
		...error === void 0 ? {} : { error }
	};
}
function webSearchDetail(item, previous) {
	const action = asRecord(item.action);
	const query = nonEmpty(item.query) ?? nonEmpty(action?.query);
	const additions = {};
	if (typeof item.query === "string") additions.query = item.query;
	if (item.action !== void 0) additions.action = item.action;
	if (action !== void 0) {
		if (Array.isArray(action.queries)) additions.queries = action.queries;
		if (typeof action.url === "string") additions.url = action.url;
		if (typeof action.pattern === "string") additions.pattern = action.pattern;
	}
	const input = mergeInput(previous?.input, additions);
	const description = query ?? nonEmpty(action?.url) ?? nonEmpty(action?.pattern);
	return {
		name: "webSearch",
		...input === void 0 ? {} : { input },
		...description === void 0 ? {} : { description: clipped(description, 200) }
	};
}
function imageViewDetail(item, previous) {
	const path = typeof item.path === "string" ? item.path : void 0;
	const input = mergeInput(previous?.input, path === void 0 ? {} : { path });
	const locations = path ? [{ path }] : previous?.locations;
	return {
		name: "imageView",
		...input === void 0 ? {} : { input },
		...locations === void 0 ? {} : { locations }
	};
}
function dynamicDetail(item, finished, previous) {
	const tool = nonEmpty(item.tool);
	const additions = {};
	if (typeof item.tool === "string") additions.tool = item.tool;
	if (item.arguments !== void 0) additions.arguments = sanitizeStructured(item.arguments);
	const input = mergeInput(previous?.input, additions);
	let output = previous?.output;
	if (Array.isArray(item.contentItems)) {
		const texts = [];
		for (const entry of item.contentItems) {
			const block = asRecord(entry);
			if (!block) continue;
			if (block.type === "inputText" && typeof block.text === "string") texts.push(redactDataUrls(block.text));
			else if (block.type === "inputImage") texts.push("[image]");
			else if (block.type === "inputAudio") texts.push("[audio]");
		}
		output = clipped(texts.join("\n"), 32e3);
	}
	const raw = { ...asRecord(previous?.rawOutput) ?? {} };
	if (item.contentItems !== void 0 && item.contentItems !== null) raw.contentItems = sanitizeStructured(item.contentItems);
	if (typeof item.success === "boolean") raw.success = item.success;
	const durationMs = finiteNumber(item.durationMs);
	if (durationMs !== void 0) raw.durationMs = durationMs;
	if (typeof item.status === "string") raw.status = item.status;
	const rawOutput = Object.keys(raw).length > 0 ? raw : void 0;
	const sanitizedError = item.error !== void 0 && item.error !== null ? sanitizeStructured(item.error) : void 0;
	const error = toolStatus(item, finished) === "failed" ? clipped(errorText(sanitizedError) ?? (typeof output === "string" && output.trim() ? output.trim() : item.status === "declined" ? "工具调用被拒绝" : "工具调用失败"), 500) : void 0;
	return {
		name: tool ?? "dynamicToolCall",
		...input === void 0 ? {} : { input },
		...output === void 0 ? {} : { output },
		...rawOutput === void 0 ? {} : { rawOutput },
		...error === void 0 ? {} : { error }
	};
}
/**
* Map one Codex app-server item to a harness tool event description.
* Non-tool items and collaboration calls return undefined so they never become external tool cards.
*/
function describeCodexTool(item, finished, previous) {
	switch (item.type) {
		case "commandExecution": return {
			title: "执行命令",
			toolKind: "execute",
			status: toolStatus(item, finished),
			detail: commandDetail(item, finished, previous)
		};
		case "fileChange": return {
			title: "修改文件",
			toolKind: "edit",
			status: toolStatus(item, finished),
			detail: fileChangeDetail(item, finished, previous)
		};
		case "mcpToolCall": return {
			title: [item.server, item.tool].filter((part) => typeof part === "string").join(".") || "MCP",
			toolKind: "mcp",
			status: toolStatus(item, finished),
			detail: mcpDetail(item, finished, previous)
		};
		case "webSearch": return {
			title: "搜索网页",
			toolKind: "search",
			status: toolStatus(item, finished),
			detail: webSearchDetail(item, previous)
		};
		case "imageView": return {
			title: "查看图片",
			toolKind: "read",
			status: toolStatus(item, finished),
			detail: imageViewDetail(item, previous)
		};
		case "dynamicToolCall": return {
			title: nonEmpty(item.tool) ?? "调用工具",
			toolKind: "tool",
			status: toolStatus(item, finished),
			detail: dynamicDetail(item, finished, previous)
		};
		default: return;
	}
}
/**
* Accumulate in-flight tool facts by call id and clear the entry once the call settles.
* Non-tool items return undefined and leave the map untouched.
*/
function trackCodexTool(pending, item, finished) {
	const id = typeof item.id === "string" ? item.id : void 0;
	const callId = id ?? randomUUID();
	const description = describeCodexTool(item, finished, id === void 0 ? void 0 : pending.get(id));
	if (description === void 0) return void 0;
	if (id !== void 0) if (finished) pending.delete(id);
	else pending.set(id, description.detail);
	return {
		callId,
		description
	};
}
//#endregion
//#region lib/types/subagents.js
const RECENT_LIMIT = 8;
/** Parent collaboration tools whose `prompt` is user-visible input delivered to each receiver. */
const PROMPT_TOOLS = new Set([
	"spawnAgent",
	"resumeAgent",
	"sendInput",
	"followupTask",
	"sendMessage"
]);
const RECEIVER_RUNNING_TOOLS = new Set([
	"spawnAgent",
	"resumeAgent",
	"sendInput",
	"followupTask"
]);
function record(value) {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
}
function label(value) {
	const name = typeof value === "string" ? value.trim() : "";
	return /^[\p{L}\p{N}_.: -]{1,64}$/u.test(name) ? name : void 0;
}
function modelName(value) {
	const name = typeof value === "string" ? value.trim() : "";
	return /^[\p{L}\p{N}_.:@+/-]{1,80}$/u.test(name) ? name : void 0;
}
function pathName(value) {
	return typeof value === "string" ? label(value.split("/").at(-1)) : void 0;
}
function count$1(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function collabStatus(status) {
	switch (status) {
		case "pendingInit": return "starting";
		case "running": return "running";
		case "completed": return "completed";
		case "errored": return "failed";
		case "interrupted":
		case "notFound":
		case "shutdown": return "stopped";
		default: return;
	}
}
function finished(status) {
	return status === "completed" || status === "stopped" || status === "failed";
}
function threadStatus(value) {
	const status = record(value);
	switch (status?.type) {
		case "active": {
			const flags = status.activeFlags;
			return Array.isArray(flags) && (flags.includes("waitingOnApproval") || flags.includes("waitingOnUserInput")) ? "waiting" : "running";
		}
		case "systemError": return "failed";
		case "notLoaded": return "stopped";
		case "idle": return "completed";
		default: return;
	}
}
/** A waiting activity label comes only from Codex active flags, never from messages or prompts. */
function waitingLabel(value) {
	const flags = record(value)?.activeFlags;
	if (!Array.isArray(flags)) return void 0;
	if (flags.includes("waitingOnApproval")) return "等待审批";
	if (flags.includes("waitingOnUserInput")) return "等待用户输入";
}
/**
* A fixed coarse activity label for one child item. The parent snapshot and process status are
* visible outside the child's read-only session, so nothing from the child's payload (command,
* query, path, tool arguments, server name, output, error, message or reasoning) is copied into
* a label: only the kind of visible work is reported.
*/
function activityLabel(item) {
	if (item === void 0) return void 0;
	switch (item.type) {
		case "commandExecution": return "执行命令";
		case "fileChange": return "修改文件";
		case "mcpToolCall": return "调用 MCP 工具";
		case "dynamicToolCall": return "调用工具";
		case "webSearch": return "搜索网页";
		case "imageView": return "查看图片";
		case "agentMessage": return "回复中";
		case "reasoning": return "思考中";
		case "plan": return "更新计划";
		default: return;
	}
}
function sameAgent(previous, next) {
	const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
	for (const key of keys) if (Reflect.get(previous, key) !== Reflect.get(next, key)) return false;
	return true;
}
/** Text of one protocol user message (text input parts only; attachments carry no inline text). */
function userMessageText(item) {
	const content = item.content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const raw of content) {
		const part = record(raw);
		if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) parts.push(part.text);
	}
	return parts.join("\n");
}
/** User-facing summary of a settled reasoning item; raw content is only a fallback when no summary exists. */
function reasoningText(item) {
	const summary = Array.isArray(item.summary) ? item.summary.filter((part) => typeof part === "string" && part.length > 0) : [];
	return (summary.length > 0 ? summary : Array.isArray(item.content) ? item.content.filter((part) => typeof part === "string" && part.length > 0) : []).join("\n\n");
}
function emptyTranscript() {
	return {
		started: false,
		active: false,
		terminal: false,
		staleTurnIds: /* @__PURE__ */ new Set(),
		activeTurnId: void 0,
		prompts: [],
		itemPhases: /* @__PURE__ */ new Map(),
		streamedText: /* @__PURE__ */ new Set(),
		streamedReasoning: /* @__PURE__ */ new Set(),
		toolDetails: /* @__PURE__ */ new Map()
	};
}
/** Multiple tool calls and thread events can report the same child. Key by its thread, never by a tool id. */
var CodexSubagents = class {
	now;
	onListenerError;
	agents = /* @__PURE__ */ new Map();
	transcripts = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	/**
	* @param now - clock for snapshot timestamps.
	* @param onListenerError - receives an observer failure; tracking and the parent stream continue regardless.
	*/
	constructor(now = Date.now, onListenerError) {
		this.now = now;
		this.onListenerError = onListenerError;
	}
	snapshot() {
		const active = [];
		const recent = [];
		for (const agent of this.agents.values()) if (finished(agent.status)) recent.push(agent);
		else active.push(agent);
		return [...active, ...recent];
	}
	/**
	* Subscribe to read-only child transcript events. Events are delivered synchronously in protocol order.
	* @param listener - called for each child prompt, reasoning, text, tool and terminal event.
	* @returns an unsubscribe function; a released listener receives nothing further.
	*/
	subscribe(listener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	publish(event) {
		for (const listener of [...this.listeners]) try {
			listener(event);
		} catch (error) {
			this.onListenerError?.(error);
		}
	}
	transcript(id) {
		let state = this.transcripts.get(id);
		if (state === void 0) {
			state = emptyTranscript();
			this.transcripts.set(id, state);
		}
		return state;
	}
	/** Reset everything scoped to one flight; earlier turns become stale so late notifications cannot mix in. */
	resetFlight(state) {
		if (state.activeTurnId !== void 0) state.staleTurnIds.add(state.activeTurnId);
		state.activeTurnId = void 0;
		state.prompts.length = 0;
		state.itemPhases.clear();
		state.streamedText.clear();
		state.streamedReasoning.clear();
		state.toolDetails.clear();
	}
	publishStart(id, agent, state) {
		state.started = true;
		state.active = true;
		this.publish({
			kind: "start",
			subagentId: id,
			...agent.name === void 0 ? {} : { name: agent.name },
			...agent.role === void 0 ? {} : { role: agent.role },
			...agent.model === void 0 ? {} : { model: agent.model },
			...agent.startedAt === void 0 ? {} : { startedAt: agent.startedAt }
		});
	}
	/** A finished child became active again: open another flight under the same subagent id. */
	reopenFlight(id, agent) {
		const state = this.transcript(id);
		if (state.terminal) return;
		this.resetFlight(state);
		this.publishStart(id, agent, state);
	}
	/**
	* Open the child's transcript channel on real activity, emitting `start` with coarse metadata only
	* at the beginning of each flight. Permanently closed transcripts never reopen.
	*/
	openSession(id) {
		const agent = this.agents.get(id);
		if (agent === void 0) return void 0;
		const state = this.transcript(id);
		if (state.terminal) return void 0;
		if (!state.active) {
			this.resetFlight(state);
			this.publishStart(id, agent, state);
		}
		return {
			agent,
			state
		};
	}
	/** Publish the end of the open flight; completed flights stay reusable, permanent closure seals the transcript. */
	publishEnd(id, agent, state) {
		state.active = false;
		if (state.activeTurnId !== void 0) state.staleTurnIds.add(state.activeTurnId);
		state.activeTurnId = void 0;
		this.publish({
			kind: "end",
			subagentId: id,
			status: agent.status === "completed" ? "completed" : agent.status === "failed" ? "failed" : "stopped",
			...agent.finishedAt === void 0 ? {} : { finishedAt: agent.finishedAt },
			...agent.durationMs === void 0 ? {} : { durationMs: agent.durationMs },
			...agent.tokens === void 0 ? {} : { tokens: agent.tokens }
		});
	}
	/**
	* End the current flight once the snapshot row is settled. `completed` is a reusable flight end;
	* `failed`/`stopped` and `seal` (thread closed/archived/deleted, process exit) permanently retire
	* the transcript. An already-ended flight is not ended twice; a new active flight always ends.
	*/
	endSession(id, seal = false) {
		const agent = this.agents.get(id);
		if (agent === void 0 || !finished(agent.status)) return;
		const state = this.transcript(id);
		if (state.terminal) return;
		const permanent = seal || agent.status === "failed" || agent.status === "stopped";
		if (!state.active) if (!state.started) this.openSession(id);
		else {
			if (permanent) state.terminal = true;
			return;
		}
		this.publishEnd(id, agent, state);
		if (permanent) state.terminal = true;
	}
	/**
	* Emit one delivered user prompt. The thread preview is the initial user message; an exact or
	* fuller copy of the same message (collab prompt, userMessage item) is not a second user turn.
	*/
	emitPrompt(id, text, source) {
		if (text.trim().length === 0) return;
		const live = this.openSession(id);
		if (live === void 0) return;
		for (const previous of live.state.prompts) {
			if (previous.text === text) return;
			if ((previous.source === "preview" || source === "preview") && (previous.text.startsWith(text) || text.startsWith(previous.text))) return;
		}
		live.state.prompts.push({
			text,
			source
		});
		this.publish({
			kind: "prompt",
			subagentId: id,
			text
		});
	}
	/** The app-server process exited: settle every still-open child transcript (active flights stop). */
	settle() {
		for (const [id, agent] of [...this.agents]) {
			if (this.transcripts.get(id)?.terminal) continue;
			if (finished(agent.status)) this.endSession(id, true);
			else {
				this.update(id, "stopped", agent.name, { lastActivity: null });
				this.endSession(id, true);
			}
		}
	}
	update(id, status, name, meta = {}) {
		const previous = this.agents.get(id);
		if (!finished(status) && this.transcripts.get(id)?.terminal === true) return;
		const timestamp = this.now();
		const nextName = name ?? previous?.name;
		const role = meta.role ?? previous?.role;
		const model = meta.model ?? previous?.model;
		const parentId = meta.parentId ?? previous?.parentId;
		const background = meta.background ?? previous?.background;
		const tokens = meta.tokens ?? previous?.tokens;
		const nowFinished = finished(status);
		const wasFinished = previous !== void 0 && finished(previous.status);
		const lastActivity = nowFinished ? void 0 : meta.lastActivity === void 0 ? previous?.lastActivity : meta.lastActivity === null ? void 0 : meta.lastActivity;
		let startedAt;
		let finishedAt;
		let durationMs;
		if (nowFinished) if (wasFinished && previous !== void 0 && previous.finishedAt !== void 0) {
			startedAt = previous.startedAt;
			finishedAt = previous.finishedAt;
			durationMs = previous.durationMs;
		} else {
			startedAt = previous?.startedAt;
			finishedAt = timestamp;
			durationMs = startedAt === void 0 ? void 0 : Math.max(0, finishedAt - startedAt);
		}
		else startedAt = wasFinished ? timestamp : previous?.startedAt ?? timestamp;
		const next = {
			id,
			status,
			...nextName === void 0 ? {} : { name: nextName },
			...role === void 0 ? {} : { role },
			...model === void 0 ? {} : { model },
			...parentId === void 0 ? {} : { parentId },
			...startedAt === void 0 ? {} : { startedAt },
			...finishedAt === void 0 ? {} : { finishedAt },
			...durationMs === void 0 ? {} : { durationMs },
			...tokens === void 0 ? {} : { tokens },
			...lastActivity === void 0 ? {} : { lastActivity },
			...background === void 0 ? {} : { background }
		};
		if (previous !== void 0 && sameAgent(previous, next)) return;
		if (nowFinished && (!wasFinished || previous?.status !== status || previous?.name !== nextName)) this.agents.delete(id);
		this.agents.set(id, next);
		if (previous?.status === "completed" && !nowFinished) this.reopenFlight(id, next);
		if (nowFinished && this.agents.size > RECENT_LIMIT) {
			const recent = [...this.agents.values()].filter((agent) => finished(agent.status));
			if (recent.length > RECENT_LIMIT) this.agents.delete(recent[0].id);
		}
	}
	/** The parent tool's status describes the request. Child outcomes are in agentsStates. */
	item(parent, value, late = false) {
		const item = record(value);
		if (item?.type === "subAgentActivity") {
			const id = item.agentThreadId;
			if (typeof id !== "string" || !id || id === parent) return;
			if (late && (!this.agents.has(id) || item.kind !== "completed" && item.kind !== "interrupted")) return;
			const name = pathName(item.agentPath);
			const meta = {
				parentId: label(parent),
				model: modelName(item.model)
			};
			switch (item.kind) {
				case "started":
				case "interacted":
					this.update(id, "running", name, meta);
					this.openSession(id);
					break;
				case "completed":
					this.update(id, "completed", name, meta);
					this.endSession(id);
					break;
				case "interrupted":
					this.update(id, "stopped", name, meta);
					this.endSession(id);
					break;
			}
			return;
		}
		if (late || item?.type !== "collabAgentToolCall" || item.senderThreadId !== parent) return;
		const meta = {
			model: modelName(item.model),
			parentId: label(item.senderThreadId),
			background: typeof item.background === "boolean" ? item.background : void 0
		};
		const states = record(item.agentsStates) ?? {};
		for (const [id, state] of Object.entries(states)) {
			const status = collabStatus(record(state)?.status);
			if (id && id !== parent && status !== void 0) this.update(id, status, void 0, meta);
		}
		const completed = item.status === "completed";
		const receivers = Array.isArray(item.receiverThreadIds) && completed ? item.receiverThreadIds.filter((id) => typeof id === "string" && id.length > 0 && id !== parent) : [];
		if (completed) {
			for (const id of receivers) if (item.tool === "closeAgent" || item.tool === "interruptAgent") this.update(id, "stopped", void 0, meta);
			else if (!Object.hasOwn(states, id) && typeof item.tool === "string" && RECEIVER_RUNNING_TOOLS.has(item.tool)) this.update(id, "running", void 0, meta);
		}
		if (completed && typeof item.prompt === "string" && typeof item.tool === "string" && PROMPT_TOOLS.has(item.tool)) for (const id of receivers) this.emitPrompt(id, item.prompt, "collab");
		for (const [id, state] of Object.entries(states)) {
			if (!id || id === parent || !this.agents.has(id) || collabStatus(record(state)?.status) === void 0) continue;
			if (finished(this.agents.get(id).status)) this.endSession(id);
			else this.openSession(id);
		}
		if (completed) for (const id of receivers) {
			const current = this.agents.get(id);
			if (current === void 0) continue;
			if (finished(current.status)) this.endSession(id);
			else if (typeof item.tool === "string" && RECEIVER_RUNNING_TOOLS.has(item.tool)) this.openSession(id);
		}
	}
	/** Whether a child notification belongs to the flight's current turn rather than an earlier completed one. */
	acceptsTurn(state, params) {
		const turnId = typeof params.turnId === "string" && params.turnId !== "" ? params.turnId : void 0;
		if (turnId === void 0) return true;
		if (state.activeTurnId !== void 0) return state.activeTurnId === turnId;
		return !state.staleTurnIds.has(turnId);
	}
	/** Emit one child delta (agent-message text or reasoning summary) to its own transcript. */
	emitChildDelta(threadId, method, params) {
		const live = this.openSession(threadId);
		if (live === void 0) return;
		const delta = typeof params.delta === "string" ? params.delta : "";
		if (delta.length === 0) return;
		const { state } = live;
		const id = typeof params.itemId === "string" ? params.itemId : "";
		if (method === "item/agentMessage/delta") {
			state.streamedText.add(id);
			const phase = state.itemPhases.get(id);
			this.publish({
				kind: "text",
				subagentId: threadId,
				text: delta,
				...phase === void 0 ? {} : { phase }
			});
			return;
		}
		if (method === "item/reasoning/summaryTextDelta") {
			state.streamedReasoning.add(id);
			this.publish({
				kind: "reasoning",
				subagentId: threadId,
				text: delta
			});
		}
	}
	/** Map one child item lifecycle to transcript events; deltas already streamed are never repeated. */
	emitChildItem(threadId, item, completed) {
		const live = this.openSession(threadId);
		if (live === void 0) return;
		const { state } = live;
		const id = typeof item.id === "string" ? item.id : "";
		if (item.type === "userMessage") {
			const text = userMessageText(item);
			if (text.length > 0) this.emitPrompt(threadId, text, "user");
			return;
		}
		if (item.type === "agentMessage") {
			if (!completed) {
				if (id !== "") {
					const phase = codexTextPhase(item.phase);
					if (phase === void 0) state.itemPhases.delete(id);
					else state.itemPhases.set(id, phase);
				}
				return;
			}
			const phase = codexTextPhase(item.phase);
			state.itemPhases.delete(id);
			if (state.streamedText.delete(id) || state.streamedText.delete("")) return;
			if (typeof item.text === "string" && item.text.length > 0) this.publish({
				kind: "text",
				subagentId: threadId,
				text: item.text,
				...phase === void 0 ? {} : { phase }
			});
			return;
		}
		if (item.type === "reasoning") {
			if (!completed) return;
			if (state.streamedReasoning.delete(id) || state.streamedReasoning.delete("")) return;
			const text = reasoningText(item);
			if (text.length > 0) this.publish({
				kind: "reasoning",
				subagentId: threadId,
				text
			});
			return;
		}
		const tracked = trackCodexTool(state.toolDetails, item, completed);
		if (tracked === void 0) return;
		const { callId, description } = tracked;
		this.publish({
			kind: "tool",
			subagentId: threadId,
			callId,
			title: description.title,
			toolKind: description.toolKind,
			status: description.status,
			detail: description.detail
		});
	}
	/**
	* Route one live child-thread item or delta notification. The parent snapshot only updates a fixed
	* coarse activity category while the child is in flight; the child's own transcript receives its
	* content. Unknown children, other conversations' threads, permanently retired children and stale
	* notifications from an earlier turn are ignored. A completed child may open another flight.
	*/
	childEvent(threadId, method, params) {
		if (typeof threadId !== "string") return;
		const agent = this.agents.get(threadId);
		if (agent === void 0 || finished(agent.status)) return;
		const transcript = this.transcript(threadId);
		if (transcript.terminal || !this.acceptsTurn(transcript, params)) return;
		if (method === "item/started" || method === "item/completed") {
			const item = record(params.item);
			if (item === void 0) return;
			const next = activityLabel(item);
			if (next !== void 0) this.update(threadId, agent.status, agent.name, { lastActivity: next });
			this.emitChildItem(threadId, item, method === "item/completed");
			return;
		}
		if (method === "item/agentMessage/delta") {
			this.update(threadId, agent.status, agent.name, { lastActivity: "回复中" });
			this.emitChildDelta(threadId, method, params);
			return;
		}
		if (method === "item/reasoning/summaryTextDelta") {
			this.update(threadId, agent.status, agent.name, { lastActivity: "思考中" });
			this.emitChildDelta(threadId, method, params);
		}
	}
	/** Child notifications have their own turn ids and can arrive while the parent is idle. */
	thread(parent, method, params) {
		if (method === "thread/started") {
			const thread = record(params.thread);
			const id = thread?.id;
			if (!thread || typeof id !== "string" || !id || id === parent) return;
			const spawn = record(record(record(thread.source)?.subAgent)?.thread_spawn);
			if ((thread.parentThreadId ?? spawn?.parent_thread_id) !== parent) return;
			const previous = this.agents.get(id);
			const name = pathName(spawn?.agent_path) ?? previous?.name ?? label(thread.agentNickname) ?? label(spawn?.agent_nickname) ?? label(thread.agentRole) ?? label(spawn?.agent_role);
			const meta = {
				role: label(thread.agentRole) ?? label(thread.agentType) ?? label(spawn?.agent_role) ?? label(spawn?.agent_type),
				model: modelName(thread.model) ?? modelName(spawn?.model),
				parentId: label(thread.parentThreadId) ?? label(spawn?.parent_thread_id),
				background: typeof thread.background === "boolean" ? thread.background : typeof spawn?.background === "boolean" ? spawn.background : void 0
			};
			const initial = threadStatus(thread.status);
			const status = initial === "completed" || !initial ? previous?.status ?? "starting" : initial;
			this.update(id, status, name, {
				...meta,
				...status === "waiting" ? { lastActivity: waitingLabel(thread.status) ?? null } : {}
			});
			if (this.agents.get(id)?.parentId !== parent) return;
			if (this.transcript(id).terminal) return;
			this.openSession(id);
			if (typeof thread.preview === "string") this.emitPrompt(id, thread.preview, "preview");
			return;
		}
		const id = params.threadId;
		if (typeof id !== "string") return;
		const agent = this.agents.get(id);
		if (!agent) return;
		if (method === "thread/tokenUsage/updated") {
			const total = record(record(params.tokenUsage)?.total);
			const reported = total?.totalTokens;
			const input = total?.inputTokens;
			const output = total?.outputTokens;
			const tokens = count$1(reported) ? reported : count$1(input) && count$1(output) ? input + output : void 0;
			if (tokens !== void 0) this.update(id, agent.status, agent.name, { tokens });
			return;
		}
		if (method === "turn/started") {
			const state = this.transcript(id);
			if (state.terminal) return;
			const turn = record(params.turn);
			const turnId = typeof turn?.id === "string" && turn.id !== "" ? turn.id : typeof params.turnId === "string" && params.turnId !== "" ? params.turnId : void 0;
			if (turnId !== void 0 && state.staleTurnIds.has(turnId) && state.activeTurnId !== turnId) return;
			this.update(id, "running", agent.name, { lastActivity: null });
			if (turnId !== void 0) {
				if (state.activeTurnId !== void 0 && state.activeTurnId !== turnId) state.staleTurnIds.add(state.activeTurnId);
				state.staleTurnIds.delete(turnId);
				state.activeTurnId = turnId;
			}
			this.openSession(id);
			return;
		}
		if (method === "turn/completed") {
			const state = this.transcript(id);
			if (state.terminal) return;
			const turn = record(params.turn);
			const turnId = typeof turn?.id === "string" && turn.id !== "" ? turn.id : typeof params.turnId === "string" && params.turnId !== "" ? params.turnId : void 0;
			if (turnId !== void 0 && state.staleTurnIds.has(turnId) && state.activeTurnId !== turnId) return;
			const status = turn?.status;
			if (turnId !== void 0 && (state.activeTurnId === turnId || state.activeTurnId === void 0)) {
				state.staleTurnIds.add(turnId);
				state.activeTurnId = void 0;
			}
			if (status === "completed") {
				this.update(id, "completed", agent.name, { lastActivity: null });
				if (!state.started) this.openSession(id);
			}
			if (status === "failed") {
				this.update(id, "failed", agent.name, { lastActivity: null });
				this.endSession(id);
			}
			if (status === "interrupted") {
				this.update(id, "stopped", agent.name, { lastActivity: null });
				this.endSession(id);
			}
			return;
		}
		if (method === "thread/closed" || method === "thread/archived" || method === "thread/deleted") {
			const current = this.agents.get(id);
			if (current !== void 0 && !finished(current.status)) this.update(id, "stopped", current.name, { lastActivity: null });
			this.endSession(id, true);
			return;
		}
		if (method !== "thread/status/changed") return;
		const status = threadStatus(params.status);
		if (status === void 0 || finished(agent.status) && (status === "completed" || status === "stopped")) return;
		const lastActivity = status === "waiting" ? waitingLabel(params.status) ?? null : null;
		this.update(id, status, agent.name, { lastActivity });
		if (status === "failed" || status === "stopped") this.endSession(id);
		else if (!finished(status)) this.openSession(id);
	}
};
//#endregion
//#region lib/types/conversation.js
/**
* One Session's Codex conversation: a long-lived `codex app-server --stdio` process.
* Each model step is one `turn/start` on a thread created with `thread/start` or reopened with `thread/resume`.
* @module
*/
/** Failure raised by the Codex app-server process. */
var CodexEngineError = class extends HarnessError {
	/**
	* @param message - names the failed stage and the safe next step.
	* @param code - `HARNESS_*` failure code.
	* @param options - standard `cause` chaining.
	*/
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "CodexEngineError";
	}
};
const THREAD_POLICY = {
	approvalPolicy: "on-request",
	approvalsReviewer: "user",
	sandbox: "workspace-write"
};
/** Child-thread notifications the adapter consumes for read-only sub-session tracking. */
function childTracked(method) {
	return method === "thread/started" || method === "thread/status/changed" || method === "thread/closed" || method === "thread/archived" || method === "thread/deleted" || method === "turn/started" || method === "turn/completed" || method === "thread/tokenUsage/updated" || method === "item/started" || method === "item/completed" || method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta";
}
/** Child item notifications carry live content; they only contribute the bounded activity label. */
function childItemEvent(method) {
	return method === "item/started" || method === "item/completed" || method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta";
}
function mcpOverrides(servers, env) {
	const args = [];
	for (const server of servers ?? []) {
		const url = new URL(server.url);
		const token = server.headers?.authorization?.match(/^Bearer (.+)$/iu)?.[1] ?? url.searchParams.get("token");
		if (token) {
			const key = "DSH_MCP_TOKEN_" + args.length;
			env[key] = token;
			url.searchParams.delete("token");
			args.push("-c", `mcp_servers.${server.name}.bearer_token_env_var=${JSON.stringify(key)}`);
		}
		args.push("-c", `mcp_servers.${server.name}.url=${JSON.stringify(url.href)}`);
	}
	return args;
}
/**
* Enforce a resolved capability policy through app-server config overrides.
* Legacy requests without capabilities return no arguments and keep Codex discovery unchanged.
*/
function capabilityOverrides(request, nativeMcpServers = []) {
	const capabilities = request.capabilities;
	if (capabilities === void 0) return [];
	const injected = new Set((request.mcpServers ?? []).map((server) => server.name));
	const args = ["-c", "skills.include_instructions=false"];
	for (const name of nativeMcpServers) {
		if (injected.has(name) || capabilities.nativeMcp[name] !== false) continue;
		const key = /^[\w-]+$/u.test(name) ? name : JSON.stringify(name);
		args.push("-c", `mcp_servers.${key}.enabled=false`);
	}
	return args;
}
function providerOverrides(env) {
	const value = env.DSH_CODEX_BASE_URL?.trim();
	if (!value || !env.OPENAI_API_KEY?.trim()) return [];
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Codex 服务地址无效");
	}
	const local = [
		"localhost",
		"127.0.0.1",
		"[::1]"
	].includes(url.hostname);
	if (url.protocol !== "https:" && !(local && url.protocol === "http:") || url.username || url.password || url.search || url.hash || value.includes(env.OPENAI_API_KEY)) throw new Error("Codex 服务地址无效");
	const provider = {
		name: "DSH Switch",
		base_url: url.href.replace(/\/$/u, ""),
		wire_api: "responses",
		env_key: "OPENAI_API_KEY"
	};
	return [
		"-c",
		"model_provider=\"dsh_switch\"",
		...Object.entries(provider).flatMap(([field, entry]) => ["-c", `model_providers.dsh_switch.${field}=${JSON.stringify(entry)}`])
	];
}
function detailOf(error) {
	const detail = typeof error === "object" && error !== null ? Reflect.get(error, "message") : void 0;
	const message = typeof detail === "string" ? detail : String(error);
	return message.length <= 500 ? message : `${message.slice(0, 499)}…`;
}
function count(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
async function askUser(ask, raw) {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) return;
	const questions = raw.map((value) => {
		const q = objectOf(value, "question");
		if (q.isSecret === true) throw new Error("不支持输入密钥");
		const options = Array.isArray(q.options) ? q.options.map((value) => textOf(objectOf(value, "option").label, "label")) : [];
		return {
			id: textOf(q.id, "id"),
			question: textOf(q.question, "question"),
			...options.length ? { options } : {}
		};
	});
	if (new Set(questions.map((q) => q.id)).size !== questions.length) return;
	const reply = await ask(questions);
	return { answers: Object.fromEntries(questions.flatMap(({ id }) => Object.hasOwn(reply, id) && reply[id]?.length ? [[id, { answers: reply[id] }]] : [])) };
}
async function askForm(ask, raw) {
	if (raw.mode !== void 0 && raw.mode !== "form") return;
	const schema = objectOf(raw.requestedSchema, "elicitation schema");
	if (schema.type !== void 0 && schema.type !== "object") return;
	const properties = objectOf(schema.properties, "elicitation properties");
	const required = new Set(Array.isArray(schema.required) ? schema.required.filter((id) => typeof id === "string") : []);
	const fields = Object.entries(properties);
	if (!fields.length || fields.length > 32 || [...required].some((id) => !Object.hasOwn(properties, id))) return;
	const result = await ask(fields.map(([id, value]) => {
		const field = objectOf(value, "elicitation field");
		const kind = field.type;
		if (kind !== "string" && kind !== "integer" && kind !== "number" && kind !== "boolean" || field.format || field.oneOf || field.pattern) throw new Error("不支持此表单字段");
		const options = kind === "boolean" ? ["是", "否"] : Array.isArray(field.enum) ? field.enum.map((v) => textOf(v, "enum value")) : [];
		return {
			id,
			question: [
				raw.message,
				field.title ?? id,
				field.description
			].filter((v) => typeof v === "string" && v.length).join(" · "),
			...options.length ? { options } : {}
		};
	}));
	const content = /* @__PURE__ */ new Map();
	for (const [id, entry] of fields) {
		const values = Object.hasOwn(result, id) ? result[id] : void 0;
		if (!values?.length && !required.has(id)) continue;
		if (!values || values.length !== 1 || typeof values[0] !== "string") return;
		const value = values[0];
		const field = objectOf(entry, "elicitation field");
		if (field.type === "boolean") {
			if (![
				"是",
				"否",
				"true",
				"false"
			].includes(value)) return;
			content.set(id, value === "是" || value === "true");
		} else if (field.type === "integer" || field.type === "number") {
			const number = Number(value);
			if (!value.trim() || !Number.isFinite(number) || field.type === "integer" && !Number.isSafeInteger(number) || typeof field.minimum === "number" && number < field.minimum || typeof field.maximum === "number" && number > field.maximum) return;
			content.set(id, number);
		} else {
			const length = [...value].length;
			if (Array.isArray(field.enum) && !field.enum.includes(value) || count(field.minLength) && length < field.minLength || count(field.maxLength) && length > field.maxLength) return;
			content.set(id, value);
		}
	}
	if (!content.size) return;
	return {
		action: "accept",
		content: Object.fromEntries(content),
		_meta: null
	};
}
/** The latest model call gives the prompt size. Thread totals include prior prompts. */
function lastUsage(value) {
	if (typeof value !== "object" || value === null || !("last" in value)) return void 0;
	const last = value.last;
	if (typeof last !== "object" || last === null) return void 0;
	const { inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteInputTokens = 0, reasoningOutputTokens } = last;
	if (!count(inputTokens) || !count(outputTokens) || !count(cachedInputTokens) || !count(cacheWriteInputTokens) || cachedInputTokens + cacheWriteInputTokens > inputTokens || !count(inputTokens + outputTokens)) return void 0;
	return {
		inputTokens: inputTokens - cachedInputTokens - cacheWriteInputTokens,
		outputTokens,
		cacheReadTokens: cachedInputTokens,
		cacheWriteTokens: cacheWriteInputTokens,
		totalTokens: inputTokens + outputTokens,
		...count(reasoningOutputTokens) && reasoningOutputTokens <= outputTokens ? { reasoningTokens: reasoningOutputTokens } : {}
	};
}
/** File extension of one image media type. */
function imageExtension(mediaType) {
	switch (mediaType) {
		case "image/png": return ".png";
		case "image/jpeg": return ".jpg";
		case "image/webp": return ".webp";
		case "image/gif": return ".gif";
		default: return ".img";
	}
}
function objectOf(value, label) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CodexEngineError(`Codex app-server returned invalid ${label}`, "HARNESS_ENGINE_START_FAILED");
	return value;
}
function textOf(value, label) {
	if (typeof value !== "string" || value.length === 0) throw new CodexEngineError(`Codex app-server returned invalid ${label}`, "HARNESS_ENGINE_START_FAILED");
	return value;
}
function authFailure(spec, error) {
	const detail = detailOf(error);
	if (!/unauthorized|sign in|login|auth/i.test(detail)) return void 0;
	return new CodexEngineError(`${spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`, "HARNESS_ENGINE_AUTH_REQUIRED", { cause: error });
}
/**
* Open a Codex app-server conversation. A failure releases the process before rejecting.
* @param spec - engine process settings.
* @param request - Session, model, directory, environment, recorded thread, and cancellation.
* @returns the live conversation.
*/
async function openCodexConversation(spec, request) {
	request.signal.throwIfAborted();
	let child;
	try {
		const env = { ...request.env };
		child = spec.spawn({
			argv: [
				spec.command,
				...spec.args,
				...providerOverrides(env),
				...capabilityOverrides(request, spec.nativeMcpServers),
				...mcpOverrides(request.mcpServers, env)
			],
			cwd: request.cwd,
			stdio: {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit"
			},
			graceMs: spec.disposeGraceMs,
			env
		});
	} catch (error) {
		throw new CodexEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
	}
	if (child.stdin === void 0 || child.stdout === void 0) throw new CodexEngineError(`${spec.displayName} started without protocol streams`, "HARNESS_ENGINE_START_FAILED");
	const session = new CodexSession(spec, child, child.stdin, child.stdout);
	try {
		return {
			externalSessionId: await session.opened(request),
			get childCount() {
				return session.commands.size;
			},
			get subagents() {
				return session.subagents.snapshot();
			},
			get contextUsed() {
				return session.contextUsed;
			},
			get contextWindow() {
				return session.contextWindow;
			},
			get plan() {
				return session.plan;
			},
			steer: (text) => session.steer(text),
			compact: () => session.compact(),
			observeSubagentSessions: (listener) => session.observeSubagentSessions(listener),
			closed: session.closed,
			close: () => session.close(),
			turn: (turn) => session.turn(turn)
		};
	} catch (error) {
		try {
			await session.close();
		} catch (closeError) {
			spec.warn(`${spec.displayName} startup cleanup failed`, closeError);
		}
		throw error;
	}
}
/** JSON-RPC session for one Codex app-server process. */
var CodexSession = class {
	spec;
	child;
	closed;
	plan;
	contextUsed;
	contextWindow;
	/** Only keep command ids. Completion may arrive while another turn is active. */
	commands = /* @__PURE__ */ new Map();
	subagents = new CodexSubagents();
	transport;
	threadId;
	active;
	outcome;
	disposal;
	constructor(spec, child, stdin, stdout) {
		this.spec = spec;
		this.child = child;
		this.transport = new JsonRpcLineTransport(stdout, stdin);
		this.transport.onRequest((method, params) => this.onRequest(method, params));
		this.transport.onNotification((method, params) => {
			try {
				this.onNotification(method, params);
			} catch (error) {
				this.active?.done.resolve({
					kind: "failed",
					code: "HARNESS_ENGINE_TURN_FAILED",
					message: `${this.spec.displayName} failed the turn: ${detailOf(error)}`
				});
			}
		});
		this.transport.start();
		const exited = child.done.then((value) => {
			this.outcome = value;
		}, (error) => {
			this.spec.warn(`${spec.displayName} process failed`, error);
		});
		this.closed = exited.then(() => {
			this.subagents.settle();
			this.transport.close();
			const turn = this.active;
			if (turn !== void 0) turn.done.resolve(this.closedOutcome(turn.request));
		});
		stdin.on("error", (error) => {
			this.spec.warn(`${spec.displayName} stdin failed`, error);
		});
	}
	/**
	* Handshake, then start or resume the thread.
	* @param request - opening request.
	* @returns the Codex thread id.
	*/
	async opened(request) {
		const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]);
		try {
			await this.transport.request("initialize", {
				clientInfo: {
					name: "deepseek-harness",
					title: "DeepSeek Harness",
					version: "0.2.3"
				},
				capabilities: { experimentalApi: false }
			}, bound);
			this.transport.notify("initialized", {});
			const params = {
				cwd: request.cwd,
				model: request.model,
				...request.instructions === void 0 ? {} : { developerInstructions: request.instructions },
				...THREAD_POLICY
			};
			const thread = objectOf(objectOf(request.resume === void 0 ? await this.transport.request("thread/start", {
				...params,
				ephemeral: false
			}, bound) : await this.transport.request("thread/resume", {
				threadId: request.resume.externalSessionId,
				excludeTurns: true,
				...params
			}, bound), "thread response").thread, "thread");
			this.threadId = textOf(thread.id, "thread id");
			return this.threadId;
		} catch (error) {
			request.signal.throwIfAborted();
			const auth = authFailure(this.spec, error);
			if (auth !== void 0) throw auth;
			if (request.resume !== void 0) throw new CodexEngineError(`${this.spec.displayName} could not resume this session's conversation: ${detailOf(error)}. Start a new session.`, "HARNESS_ENGINE_SESSION_LOST", { cause: error });
			throw new CodexEngineError(`${this.spec.displayName} did not become ready: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
		}
	}
	/**
	* Subscribe to read-only transcript events of child threads. A failing observer never breaks the stream.
	* @param listener - receives each event synchronously in protocol order.
	* @returns an unsubscribe function.
	*/
	observeSubagentSessions(listener) {
		return this.subagents.subscribe(listener);
	}
	async steer(text) {
		const turn = this.active;
		if (!turn?.turnId || turn.request.signal.aborted || !text.trim()) throw new Error("没有可追加指令的回合");
		await this.transport.request("turn/steer", {
			threadId: this.threadId,
			expectedTurnId: turn.turnId,
			input: [{
				type: "text",
				text,
				text_elements: []
			}]
		}, AbortSignal.any([turn.request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]));
	}
	async compact() {
		if (this.active || !this.threadId || this.disposal) throw new Error("当前无法压缩会话");
		await this.transport.request("thread/compact/start", { threadId: this.threadId }, AbortSignal.timeout(this.spec.startTimeoutMs));
	}
	/**
	* Run one turn on the open thread.
	* @param request - input, cancellation, and reporting callbacks.
	* @returns the turn's terminal outcome.
	*/
	async turn(request) {
		const threadId = this.threadId;
		if (this.disposal !== void 0 || threadId === void 0) return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} is not running.`
		};
		if (request.signal.aborted) return { kind: "cancelled" };
		const done = Promise.withResolvers();
		const active = {
			request,
			done,
			started: Promise.withResolvers(),
			turnId: void 0,
			streamedItems: /* @__PURE__ */ new Set(),
			itemPhases: /* @__PURE__ */ new Map(),
			rounds: new CodexTurnNarrative(),
			streamedReasoning: /* @__PURE__ */ new Set(),
			toolDetails: /* @__PURE__ */ new Map(),
			early: []
		};
		let timer;
		const timedOut = Promise.withResolvers();
		const interrupt = () => {
			if (active.turnId === void 0) return;
			this.transport.request("turn/interrupt", {
				threadId,
				turnId: active.turnId
			}).catch((error) => {
				this.spec.warn(`${this.spec.displayName} interrupt failed`, error);
			});
		};
		const onAbort = () => {
			timer = setTimeout(() => timedOut.resolve(), this.spec.cancelGraceMs);
			interrupt();
		};
		const input = [];
		const staged = [];
		try {
			for (const part of request.content ?? [...request.text, ...request.images]) {
				request.signal.throwIfAborted();
				if (typeof part === "string") {
					input.push({
						type: "text",
						text: part,
						text_elements: []
					});
					continue;
				}
				const image = part;
				const path = image.path ?? await this.stage(image);
				if (path === void 0) {
					this.spec.warn(`${this.spec.displayName} could not stage ${image.name ?? "an image"} for the turn`, /* @__PURE__ */ new Error("no readable path"));
					input.push({
						type: "text",
						text: `[image omitted because this engine could not read it: ${image.name ?? `${image.width}x${image.height} ${image.mediaType}`}]`
					});
					continue;
				}
				if (image.path === void 0) staged.push(path);
				input.push({
					type: "localImage",
					path
				});
			}
			request.signal.throwIfAborted();
			this.active = active;
			request.signal.addEventListener("abort", onAbort, { once: true });
			const start = this.transport.request("turn/start", {
				threadId,
				input,
				...request.reasoningEffort === void 0 ? {} : { effort: request.reasoningEffort }
			});
			const response = await Promise.race([start, timedOut.promise]);
			if (response === void 0 && request.signal.aborted) {
				await this.close();
				return { kind: "cancelled" };
			}
			active.turnId = textOf(objectOf(objectOf(response, "turn/start response").turn, "turn").id, "turn id");
			active.started.resolve();
			request.delivered();
			if (request.signal.aborted) interrupt();
			for (const { method, params } of active.early) this.onNotification(method, params);
			active.early.length = 0;
			const outcome = await Promise.race([done.promise, timedOut.promise]);
			if (outcome !== void 0) return outcome;
			await this.close();
			return { kind: "cancelled" };
		} catch (error) {
			if (request.signal.aborted) return { kind: "cancelled" };
			const auth = authFailure(this.spec, error);
			if (auth !== void 0) return {
				kind: "failed",
				code: auth.code,
				message: auth.message
			};
			return {
				kind: "failed",
				code: "HARNESS_ENGINE_TURN_FAILED",
				message: `${this.spec.displayName} failed the turn: ${detailOf(error)}`
			};
		} finally {
			const finalStep = active.rounds.finish();
			if (finalStep !== void 0) active.request.emit(finalStep);
			active.started.resolve();
			if (request.signal.aborted) this.clearTurnCommands(active);
			this.active = void 0;
			if (timer !== void 0) clearTimeout(timer);
			request.signal.removeEventListener("abort", onAbort);
			for (const path of staged) await rm(path, { force: true }).catch((error) => {
				this.spec.warn(`${this.spec.displayName} could not remove a staged image`, error);
			});
		}
	}
	/**
	* Write one image the attachment store addresses by bytes to a readable path for the turn.
	* @param image - image whose bytes are written.
	* @returns the path, or undefined when the write failed.
	*/
	async stage(image) {
		const path = join(tmpdir(), `dsh-harness-codex-${randomUUID()}${imageExtension(image.mediaType)}`);
		try {
			await writeFile(path, image.data, {
				mode: 384,
				flag: "wx"
			});
			return path;
		} catch (error) {
			this.spec.warn(`${this.spec.displayName} could not write a staged image`, error);
			return;
		}
	}
	/**
	* Stop the process. Idempotent.
	* @returns after the process range is released.
	*/
	close() {
		return this.disposal ??= (async () => {
			this.transport.close();
			this.child.stdin?.end();
			let quiescent = false;
			try {
				quiescent = await this.child.waitForExit(AbortSignal.timeout(this.spec.disposeEofGraceMs));
			} catch (error) {
				this.spec.warn(`${this.spec.displayName} exit observation failed`, error);
			}
			if (!quiescent) {
				this.child.terminate();
				await this.child.waitForExit();
			}
		})();
	}
	closedOutcome(request) {
		if (request.signal.aborted) return { kind: "cancelled" };
		const outcome = this.outcome;
		const how = outcome === void 0 ? "ended its protocol stream" : outcome.signal === null ? `exited with code ${String(outcome.exitCode)}` : `was terminated by ${outcome.signal}`;
		return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} ${how} during the turn.`
		};
	}
	async onRequest(method, params) {
		if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
			const turn = this.active;
			const command = typeof params.command === "string" ? params.command : method;
			if (turn === void 0 || turn.request.signal.aborted || params.threadId !== this.threadId || turn.turnId !== void 0 && params.turnId !== turn.turnId) return { decision: "decline" };
			return { decision: await turn.request.decide({
				toolName: method,
				title: command
			}) === "allow" && turn === this.active && !turn.request.signal.aborted ? "accept" : "decline" };
		}
		if (method === "item/permissions/requestApproval") return {
			permissions: {},
			scope: "turn"
		};
		const meta = typeof params._meta === "object" && params._meta !== null && !Array.isArray(params._meta) ? params._meta : void 0;
		if (method === "mcpServer/elicitation/request" && params.mode === "form" && meta?.codex_approval_kind === "mcp_tool_call") {
			const turn = this.active;
			const decline = {
				action: "decline",
				content: null,
				_meta: null
			};
			if (turn === void 0 || params.threadId !== this.threadId || turn.request.signal.aborted) return decline;
			if (turn.turnId === void 0) await turn.started.promise;
			if (this.active !== turn || !turn.turnId || turn.request.signal.aborted || params.turnId != null && params.turnId !== turn.turnId) return decline;
			const server = typeof params.serverName === "string" && params.serverName ? params.serverName : "mcp";
			const tool = typeof meta.tool_name === "string" && meta.tool_name || typeof meta.tool_title === "string" && meta.tool_title || "";
			const title = typeof params.message === "string" && params.message ? params.message : `MCP tool ${server}${tool ? "/" + tool : ""}`;
			return await turn.request.decide({
				toolName: `mcp:${server}${tool ? "/" + tool : ""}`,
				title
			}) === "allow" && turn === this.active && !turn.request.signal.aborted ? {
				action: "accept",
				content: {},
				_meta: null
			} : decline;
		}
		if (method === "item/tool/requestUserInput" || method === "mcpServer/elicitation/request") {
			const turn = this.active;
			const form = method === "mcpServer/elicitation/request";
			const decline = form ? {
				action: "decline",
				content: null,
				_meta: null
			} : { answers: {} };
			if (!turn?.request.ask || params.threadId !== this.threadId || turn.request.signal.aborted) return decline;
			if (turn.turnId === void 0) await turn.started.promise;
			if (this.active !== turn || !turn.turnId || turn.request.signal.aborted || params.turnId !== turn.turnId && !(form && params.turnId == null)) return decline;
			try {
				const result = form ? await askForm(turn.request.ask, params) : await askUser(turn.request.ask, params.questions);
				return turn === this.active && !turn.request.signal.aborted ? result ?? decline : decline;
			} catch {
				return decline;
			}
		}
		throw new JsonRpcResponseError(-32601, `${this.spec.displayName} does not handle ${method}`);
	}
	clearTurnCommands(turn) {
		for (const [id, owner] of this.commands) if (owner === turn.turnId) this.commands.delete(id);
	}
	onNotification(method, params) {
		const turn = this.active;
		if (this.threadId === void 0) return;
		if (params.threadId !== this.threadId) {
			if (childTracked(method)) if (turn && turn.turnId === void 0) turn.early.push({
				method,
				params
			});
			else if (childItemEvent(method)) this.subagents.childEvent(params.threadId, method, params);
			else this.subagents.thread(this.threadId, method, params);
			return;
		}
		if (method === "item/completed" && typeof params.item === "object" && params.item !== null && Reflect.get(params.item, "type") === "commandExecution") {
			const id = Reflect.get(params.item, "id");
			if (typeof id === "string" && (params.turnId === void 0 || this.commands.get(id) === params.turnId)) this.commands.delete(id);
		}
		if (turn === void 0) {
			if (method === "item/completed") this.subagents.item(this.threadId, params.item, true);
			if (method === "thread/tokenUsage/updated") this.readUsage(params.tokenUsage);
			return;
		}
		if (turn.turnId === void 0) {
			if (method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta" || method === "item/started" || method === "item/completed" || method === "turn/completed" || method === "thread/tokenUsage/updated" || method === "turn/plan/updated") turn.early.push({
				method,
				params
			});
			return;
		}
		if (params.turnId !== void 0 && params.turnId !== turn.turnId) return;
		if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
			this.plan = params.plan.flatMap((step) => {
				if (!step || typeof step !== "object" || !("step" in step) || typeof step.step !== "string") return [];
				const status = "status" in step ? step.status : "";
				return [(status === "completed" ? "已完成" : status === "inProgress" ? "进行中" : "待处理") + " · " + step.step];
			});
			return;
		}
		if (method === "item/started" || method === "item/completed") this.subagents.item(this.threadId, params.item);
		if (method === "thread/tokenUsage/updated") {
			if (params.turnId !== turn.turnId) return;
			const usage = this.readUsage(params.tokenUsage);
			if (usage !== void 0) {
				const { inputTokens, outputTokens } = params.tokenUsage.total ?? {};
				const lastInput = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
				let turnTotals;
				if (count(inputTokens) && count(outputTokens) && inputTokens >= lastInput && outputTokens >= usage.outputTokens) {
					turn.usageBase ??= {
						input: inputTokens - lastInput,
						output: outputTokens - usage.outputTokens
					};
					const input = inputTokens - turn.usageBase.input;
					const output = outputTokens - turn.usageBase.output;
					if (input >= lastInput && output >= usage.outputTokens) turnTotals = {
						input,
						output
					};
				}
				turn.request.emit({
					kind: "usage",
					usage,
					...turnTotals && { turnTotals }
				});
			}
			return;
		}
		if (method === "item/started") {
			const item = params.item;
			if (typeof item === "object" && item !== null) {
				const record = item;
				this.onTool(turn, record, false);
				this.trackRoundItem(turn, record, false);
				const id = Reflect.get(record, "id");
				if (Reflect.get(record, "type") === "agentMessage" && typeof id === "string" && id !== "") {
					const phase = codexTextPhase(Reflect.get(record, "phase"));
					if (phase === void 0) turn.itemPhases.delete(id);
					else turn.itemPhases.set(id, phase);
				}
			}
			if (typeof item === "object" && item !== null && Reflect.get(item, "type") === "commandExecution") {
				const id = Reflect.get(item, "id");
				if (typeof id === "string" && id !== "") this.commands.set(id, turn.turnId);
			}
			return;
		}
		if (method === "item/agentMessage/delta") {
			const text = typeof params.delta === "string" ? params.delta : void 0;
			if (text !== void 0 && text.length > 0) {
				const id = typeof params.itemId === "string" ? params.itemId : "";
				turn.streamedItems.add(id);
				this.emitText(turn, text, turn.itemPhases.get(id));
			}
			return;
		}
		if (method === "item/reasoning/summaryTextDelta") {
			if (typeof params.delta === "string" && params.delta.length > 0) {
				turn.streamedReasoning.add(typeof params.itemId === "string" ? params.itemId : "");
				this.emitReasoning(turn, params.delta);
			}
			return;
		}
		if (method === "item/completed") {
			const item = objectOf(params.item, "item");
			this.onItem(turn, item);
			return;
		}
		if (method !== "turn/completed") return;
		const completed = objectOf(params.turn, "turn");
		if (completed.id !== void 0 && completed.id !== turn.turnId) return;
		const status = completed.status;
		if (status !== "completed") this.clearTurnCommands(turn);
		if (turn.request.signal.aborted || status === "interrupted") {
			turn.done.resolve({ kind: "cancelled" });
			return;
		}
		if (status === "completed") {
			turn.done.resolve({ kind: "completed" });
			return;
		}
		const detail = detailOf(completed.error ?? status);
		if (/context window/i.test(detail)) {
			turn.done.resolve({ kind: "max-tokens" });
			return;
		}
		turn.done.resolve({
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} failed the turn: ${detail}`
		});
	}
	readUsage(sample) {
		const usage = lastUsage(sample);
		if (!usage) return;
		if (typeof sample === "object" && sample !== null && "modelContextWindow" in sample && count(sample.modelContextWindow) && sample.modelContextWindow > 0) this.contextWindow = sample.modelContextWindow;
		this.contextUsed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
		return usage;
	}
	onItem(turn, item) {
		if (item.type === "reasoning") {
			const id = typeof item.id === "string" ? item.id : "";
			if (turn.streamedReasoning.delete(id) || turn.streamedReasoning.delete("")) return;
			const summary = Array.isArray(item.summary) ? item.summary.filter((part) => typeof part === "string" && part.length > 0) : [];
			const content = summary.length > 0 ? summary : Array.isArray(item.content) ? item.content.filter((part) => typeof part === "string" && part.length > 0) : [];
			if (content.length > 0) this.emitReasoning(turn, content.join("\n\n"));
			return;
		}
		if (item.type === "agentMessage") {
			const id = typeof item.id === "string" ? item.id : "";
			const phase = codexTextPhase(item.phase);
			turn.itemPhases.delete(id);
			if (!(turn.streamedItems.delete(id) || turn.streamedItems.delete("")) && typeof item.text === "string" && item.text.length > 0) this.emitText(turn, item.text, phase);
			return;
		}
		this.onTool(turn, item, true);
		this.trackRoundItem(turn, item, true);
	}
	/** Emit any proven model-request boundary before visible text content. */
	emitText(turn, text, phase) {
		for (const step of turn.rounds.output()) turn.request.emit(step);
		turn.request.emit({
			kind: "text",
			text,
			...phase === void 0 ? {} : { phase }
		});
	}
	/** Emit any proven model-request boundary before reasoning content. */
	emitReasoning(turn, text) {
		for (const step of turn.rounds.output()) turn.request.emit(step);
		turn.request.emit({
			kind: "reasoning",
			text
		});
	}
	/** A collaboration tool call is a model-issued tool round even though it never becomes a tool card. */
	trackRoundItem(turn, item, finished) {
		if (item.type !== "collabAgentToolCall") return;
		const id = typeof item.id === "string" && item.id !== "" ? `collab:${item.id}` : "";
		if (finished) turn.rounds.toolSettle(id);
		else turn.rounds.toolStart(id);
	}
	onTool(turn, item, finished) {
		const tracked = trackCodexTool(turn.toolDetails, item, finished);
		if (tracked === void 0) return;
		const { callId, description } = tracked;
		if (finished) turn.rounds.toolSettle(callId);
		else turn.rounds.toolStart(callId);
		turn.request.emit({
			kind: "tool",
			callId,
			title: description.title,
			toolKind: description.toolKind,
			status: description.status,
			detail: description.detail
		});
	}
};
//#endregion
//#region lib/types/index.js
/**
* Codex engine for the harness. Each Session bound to this engine keeps one `codex app-server --stdio`
* process. Model steps are `turn/start` requests on a thread, resumed with `thread/resume` after the
* process is released.
* @module dsh-harness-engine-codex
*/
const name = "harness-engine-codex";
const inject = ["harness", "subprocess"];
const APP_SERVER_ARGS = ["app-server", "--stdio"];
/** Read only the native MCP server names from Codex settings. Never retain values or credentials. */
function nativeMcpServers(file) {
	try {
		const servers = parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, "")).mcp_servers;
		return typeof servers === "object" && servers !== null && !Array.isArray(servers) ? Object.keys(servers) : [];
	} catch {
		return [];
	}
}
const permissionMode = z.union([
	"allow",
	"ask",
	"reject"
]);
const Model = z.object({
	id: z.string().min(1).required().description("Model id passed to the Codex thread."),
	name: z.string().min(1).description("Name shown in model selectors; omission shows the id."),
	default: z.boolean().default(false).description("Whether a blank session that switches to this engine records this model."),
	contextWindow: z.natural().min(1).description("Combined request and response context in tokens."),
	efforts: z.array(z.string().min(1)).default([]).description("Selectable reasoning efforts passed as turn effort."),
	defaultEffort: z.string().min(1).description("Effort used when a session selects none."),
	inputModalities: z.array(z.union(["text", "image"])).default(["text"]).description("Input modalities the model accepts.")
});
const Route = z.object({
	displayName: z.string().min(1).required().description("Provider group name in model selectors."),
	env: z.dict(z.string()).default({}).description("Literal environment entries for the Codex process."),
	credentialEnv: z.dict(z.string()).default({}).description("Environment entries resolved from credential references, keyed by variable name."),
	models: z.array(Model).required().description("Models of the route.")
});
const Config = z.object({
	engine: z.string().min(1).required().description("Engine identity recorded in session bindings."),
	displayName: z.string().min(1).required().description("Display name in lock and failure messages."),
	preset: z.string().min(1).required().description("Agent preset whose sessions this engine serves."),
	command: z.string().min(1).required().description("Codex executable."),
	configFile: z.string().min(1).description("Codex config.toml. Its model, profiles and catalog supplement the route models."),
	args: z.array(z.string()).default(APP_SERVER_ARGS).description("Arguments of the executable. Omission starts app-server --stdio."),
	routes: z.dict(Route).required().description("Provider routes of the engine, keyed by route name."),
	auxiliaryRoute: z.union([z.object({
		provider: z.string().min(1).required(),
		model: z.string().min(1).required()
	}), z.const(void 0)]).description("Route answering auxiliary requests such as session titles."),
	permission: z.object({
		presets: z.dict(permissionMode).default({
			"workspace-write": "ask",
			"danger-full-access": "allow"
		}),
		fallback: permissionMode.default("reject")
	}).default({}).description("Answers to permission requests by the session's permission preset."),
	idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 6e4).description("Idle time after which a session's Codex process is released."),
	approvalTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).description("Time after which an unanswered permission request is denied."),
	startTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6e4).description("Bound for startup."),
	cancelGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(1e4).description("Wait for a cancelled turn before the process is released."),
	disposeEofGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6e3).description("Grace after stdin EOF before termination."),
	disposeGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(3e3).description("Grace between termination tiers.")
});
function listedModels(models) {
	return models.map((model) => ({
		id: model.id,
		name: model.name ?? model.id,
		...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
		...model.efforts === void 0 || model.efforts.length === 0 ? {} : { efforts: model.efforts },
		...model.defaultEffort === void 0 ? {} : { defaultEffort: model.defaultEffort },
		inputModalities: model.inputModalities ?? ["text"]
	}));
}
function policyModel(models) {
	return models.find((model) => model.default === true) ?? models[0];
}
function included(efforts, preferred) {
	return preferred !== void 0 && efforts.includes(preferred) ? preferred : void 0;
}
function catalogPath(file, configured) {
	return configured ?? join(dirname(file), "models_cache.json");
}
function fromConfig(found, catalog, fallback) {
	const policy = policyModel(fallback);
	const configured = new Map(fallback.map((model) => [model.id, model]));
	const ids = /* @__PURE__ */ new Set();
	if (found.primary) ids.add(found.primary.id);
	for (const id of configured.keys()) ids.add(id);
	for (const id of found.models.keys()) ids.add(id);
	for (const [id, row] of catalog ?? []) if (!row.hidden) ids.add(id);
	return Array.from(ids, (id) => {
		const known = configured.get(id);
		const settings = found.models.get(id);
		const row = catalog?.get(id);
		const efforts = [...row?.efforts.length ? row.efforts : known?.efforts ?? policy?.efforts ?? []];
		const defaultEffort = included(efforts, settings?.effort) ?? included(efforts, row?.defaultEffort) ?? included(efforts, (known ?? policy)?.defaultEffort);
		const contextWindow = Math.max(settings?.contextWindow ?? 0, known?.contextWindow ?? 0, row?.contextWindow ?? 0);
		return {
			id,
			name: known?.name ?? row?.name ?? id,
			default: found.primary ? found.primary.id === id : known?.default === true,
			...contextWindow > 0 && { contextWindow },
			...efforts.length > 0 && { efforts },
			...defaultEffort && { defaultEffort },
			inputModalities: known?.inputModalities ?? row?.inputModalities ?? policy?.inputModalities ?? ["text"]
		};
	});
}
function harnessRoutes(routes, read) {
	return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
		displayName: route.displayName,
		env: route.env ?? {},
		credentialEnv: route.credentialEnv ?? {},
		get models() {
			return listedModels(read(route));
		}
	}]));
}
function selectionOf(engine, routes, read) {
	for (const [provider, route] of Object.entries(routes)) {
		const marked = read(route).find((model) => model.default === true);
		if (marked !== void 0) return {
			provider,
			model: marked.id
		};
	}
	for (const [provider, route] of Object.entries(routes)) {
		const first = read(route)[0];
		if (first !== void 0) return {
			provider,
			model: first.id
		};
	}
	throw new Error(`harness-engine-codex "${engine}": routes must list at least one model`);
}
/**
* Register the configured Codex engine on `ctx.harness` for this plugin's lifetime.
* Catalog rows are read from `configFile` when it is set. The Codex process starts only when a Session opens a turn.
* @param ctx - plugin context providing the harness and subprocess services.
* @param config - validated engine settings.
*/
function apply(ctx, config) {
	const resolved = config;
	const permission = resolved.permission;
	const configFile = resolved.configFile === void 0 ? void 0 : isAbsolute(resolved.configFile) ? resolved.configFile : resolve(resolved.configFile);
	let reportedFallback = false;
	const read = (route) => {
		if (configFile === void 0) return route.models;
		const derived = readCodexModels(configFile);
		if (derived === void 0) {
			if (!reportedFallback) {
				reportedFallback = true;
				ctx.logger.warn(`harness-engine-codex "${resolved.engine}": cannot read ${configFile}; using configured models`);
			}
			return route.models;
		}
		reportedFallback = false;
		return fromConfig(derived, readCodexCatalog(catalogPath(configFile, derived.catalogFile)), route.models);
	};
	const routes = harnessRoutes(resolved.routes, read);
	const spec = {
		displayName: resolved.displayName,
		command: resolved.command,
		args: resolved.args,
		startTimeoutMs: resolved.startTimeoutMs,
		cancelGraceMs: resolved.cancelGraceMs,
		disposeEofGraceMs: resolved.disposeEofGraceMs,
		disposeGraceMs: resolved.disposeGraceMs,
		get nativeMcpServers() {
			return configFile === void 0 ? [] : nativeMcpServers(configFile);
		},
		spawn: (request) => ctx.subprocess.spawn(configFile && request.env?.CODEX_HOME === void 0 ? {
			...request,
			env: {
				...request.env,
				CODEX_HOME: dirname(configFile)
			}
		} : request),
		warn: (message, error) => {
			ctx.logger.warn(`harness-engine-codex "${resolved.engine}": ${message}: %o`, error);
		}
	};
	ctx.harness.registerEngine({
		id: resolved.engine,
		launch: {
			command: resolved.command,
			args: resolved.args,
			configFile
		},
		displayName: resolved.displayName,
		preset: resolved.preset,
		routes,
		get defaultModel() {
			return selectionOf(resolved.engine, resolved.routes, read);
		},
		...resolved.auxiliaryRoute === void 0 ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
		permission: {
			presets: permission.presets,
			fallback: permission.fallback
		},
		idleTimeoutMs: resolved.idleTimeoutMs,
		...resolved.approvalTimeoutMs === void 0 ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
		open: (request) => openCodexConversation(spec, request)
	});
	if (configFile !== void 0) watchConfig(ctx, resolved.engine, configFile, routes);
}
/** Reload the composer catalog when CC Switch rewrites the shared Codex config. */
function watchConfig(ctx, engine, file, routes) {
	let previous = catalogKey(routes);
	let timer;
	const watchers = /* @__PURE__ */ new Map();
	let catalog = catalogPath(file, readCodexModels(file)?.catalogFile);
	function changed(dir, filename) {
		const path = filename === null ? void 0 : join(dir, filename.toString());
		if (path !== void 0 && path !== file && path !== catalog) return;
		if (timer !== void 0) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = void 0;
			invalidateCodexConfig(file);
			catalog = catalogPath(file, readCodexModels(file)?.catalogFile);
			invalidateCodexConfig(catalog);
			updateWatchers();
			const next = catalogKey(routes);
			if (next === previous) return;
			previous = next;
			for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
		}, 200);
	}
	function updateWatchers() {
		const dirs = new Set([dirname(file), dirname(catalog)]);
		for (const [dir, watcher] of watchers) {
			if (dirs.has(dir)) continue;
			watcher.close();
			watchers.delete(dir);
		}
		for (const dir of dirs) {
			if (watchers.has(dir)) continue;
			try {
				const watcher = watch(dir, { persistent: false }, (_event, filename) => changed(dir, filename));
				watchers.set(dir, watcher);
				watcher.on("error", (error) => {
					ctx.logger.warn(`harness-engine-codex "${engine}": stopped watching ${dir}: %o`, error);
					if (watchers.get(dir) === watcher) watchers.delete(dir);
					watcher.close();
				});
			} catch (error) {
				ctx.logger.warn(`harness-engine-codex "${engine}": not watching ${dir}: %o`, error);
			}
		}
	}
	updateWatchers();
	ctx.effect(() => () => {
		if (timer !== void 0) clearTimeout(timer);
		for (const watcher of watchers.values()) watcher.close();
		watchers.clear();
	}, `harness-engine-codex "${engine}": config watch`);
}
function catalogKey(routes) {
	return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map((model) => `${model.id}\t${model.name}\t${model.contextWindow ?? ""}\t${model.defaultEffort ?? ""}\t${(model.efforts ?? []).join(",")}\t${(model.inputModalities ?? ["text"]).join(",")}`).join("\n")}`).join("\n");
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map