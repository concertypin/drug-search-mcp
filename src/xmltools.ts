/**
 * xml-to-markdown.ts
 * XML → Markdown converter for Cloudflare Workers
 *
 * Constraints:
 *  - No DOM / DOMParser (Workers environment)
 *  - Runs well within 10 ms for typical documents
 *  - Hand-rolled recursive-descent parser (no regex-only hacks)
 *  - Handles: CDATA, comments, PIs, entities, attributes, nested tables,
 *    mixed content, self-closing tags, XML declaration, DOCTYPE
 *
 * Public API
 *   xmlToMarkdown(xml: string, options?: Partial<Options>): string
 */

// ─────────────────────────────────────────────────────────────────────────────
// 1. Types
// ─────────────────────────────────────────────────────────────────────────────

export interface Options {
    /** 'pipe' (default) or 'html' */
    tableStyle: "pipe" | "html";
    /** Element names that map to Markdown headings */
    headingTags: string[];
    /** Element names that become list items */
    listTags: string[];
    /** Element names that become fenced code blocks */
    codeTags: string[];
    /** Element names rendered as block paragraphs */
    blockTags: string[];
    /** Element names rendered inline (tags stripped) */
    inlineTags: string[];
    /** Show attributes as HTML in output (unused in rendering, reserved) */
    keepAttrs: boolean;
    /** Treat unknown elements as block-level (default: true) */
    unknownBlock: boolean;
}

type Attrs = Record<string, string>;

interface TextNode {
    type: "text";
    value: string;
}
interface CDataNode {
    type: "cdata";
    value: string;
}
interface CommentNode {
    type: "comment";
    value: string;
}
interface ElementNode {
    type: "element";
    name: string;
    attrs: Attrs;
    children: ASTNode[];
}
interface RootNode {
    type: "root";
    children: ASTNode[];
}

type ASTNode = TextNode | CDataNode | CommentNode | ElementNode | RootNode;

// ── Token types (internal) ────────────────────────────────────────────────────

interface TokOpen {
    type: "open";
    name: string;
    attrs: Attrs;
    selfClose: boolean;
}
interface TokClose {
    type: "close";
    name: string;
}
interface TokText {
    type: "text";
    value: string;
}
interface TokCData {
    type: "cdata";
    value: string;
}
interface TokComment {
    type: "comment";
    value: string;
}
interface TokPI {
    type: "pi";
    target: string;
    value: string;
}
interface TokDoctype {
    type: "doctype";
    value: string;
}
interface TokXmlDecl {
    type: "xmldecl";
}

type Token =
    | TokOpen
    | TokClose
    | TokText
    | TokCData
    | TokComment
    | TokPI
    | TokDoctype
    | TokXmlDecl;

interface RenderCtx {
    depth: number;
    parentTagName?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Tokeniser
// ─────────────────────────────────────────────────────────────────────────────

function* tokenise(src: string): Generator<Token> {
    let i = 0;
    const len = src.length;

    while (i < len) {
        if (src[i] !== "<") {
            const start = i;
            while (i < len && src[i] !== "<") i++;
            const raw = src.slice(start, i);
            if (raw) yield { type: "text", value: decodeEntities(raw) };
            continue;
        }

        i++; // skip '<'

        // XML declaration  <?xml ... ?>
        if (src.startsWith("?xml", i)) {
            const end = src.indexOf("?>", i);
            if (end === -1) {
                i = len;
                continue;
            }
            i = end + 2;
            yield { type: "xmldecl" };
            continue;
        }

        // Processing instruction  <?target value?>
        if (src[i] === "?") {
            i++;
            const end = src.indexOf("?>", i);
            if (end === -1) {
                i = len;
                continue;
            }
            const body = src.slice(i, end).trim();
            const sp = body.search(/\s/);
            const target = sp === -1 ? body : body.slice(0, sp);
            const value = sp === -1 ? "" : body.slice(sp + 1).trim();
            i = end + 2;
            yield { type: "pi", target, value };
            continue;
        }

        // Comment  <!-- ... -->
        if (src.startsWith("!--", i)) {
            i += 3;
            const end = src.indexOf("-->", i);
            if (end === -1) {
                i = len;
                continue;
            }
            yield { type: "comment", value: src.slice(i, end).trim() };
            i = end + 3;
            continue;
        }

        // DOCTYPE
        if (src.startsWith("!DOCTYPE", i) || src.startsWith("!doctype", i)) {
            let depth = 1;
            let j = i;
            while (j < len && depth > 0) {
                if (src[j] === "<") depth++;
                else if (src[j] === ">") depth--;
                j++;
            }
            yield { type: "doctype", value: src.slice(i, j - 1) };
            i = j;
            continue;
        }

        // CDATA  <![CDATA[ ... ]]>
        if (src.startsWith("![CDATA[", i)) {
            i += 8;
            const end = src.indexOf("]]>", i);
            if (end === -1) {
                i = len;
                continue;
            }
            yield { type: "cdata", value: src.slice(i, end) };
            i = end + 3;
            continue;
        }

        // Closing tag  </name>
        if (src[i] === "/") {
            i++;
            const nameEnd = src.indexOf(">", i);
            if (nameEnd === -1) {
                i = len;
                continue;
            }
            yield {
                type: "close",
                name: src.slice(i, nameEnd).trim().toLowerCase(),
            };
            i = nameEnd + 1;
            continue;
        }

        // Opening / self-closing tag — read until '>' respecting quoted attrs
        let tagSrc = "";
        while (i < len) {
            const ch = src[i];
            if (ch === '"' || ch === "'") {
                const q = ch;
                tagSrc += ch;
                i++;
                while (i < len && src[i] !== q) {
                    tagSrc += src[i];
                    i++;
                }
                if (i < len) {
                    tagSrc += src[i];
                    i++;
                }
                continue;
            }
            if (ch === ">") {
                i++;
                break;
            }
            tagSrc += ch;
            i++;
        }

        const selfClose = tagSrc.endsWith("/");
        const tagBody = selfClose ? tagSrc.slice(0, -1).trim() : tagSrc.trim();
        const { name, attrs } = parseTag(tagBody);
        if (!name) continue;

        yield { type: "open", name: name.toLowerCase(), attrs, selfClose };
        if (selfClose) yield { type: "close", name: name.toLowerCase() };
    }
}

function parseTag(s: string): { name: string; attrs: Attrs } {
    const spIdx = s.search(/[\s\t\n\r]/);
    if (spIdx === -1) return { name: s, attrs: {} };
    return {
        name: s.slice(0, spIdx),
        attrs: parseAttrs(s.slice(spIdx + 1).trim()),
    };
}

function parseAttrs(s: string): Attrs {
    const result: Attrs = {};
    const re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))|([^\s=]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
        const g5 = m[5];
        const g1 = m[1];
        if (g5) {
            result[g5.toLowerCase()] = "";
        } else if (g1) {
            result[g1.toLowerCase()] = decodeEntities(
                m[2] ?? m[3] ?? m[4] ?? ""
            );
        }
    }
    return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Entity decoder
// ─────────────────────────────────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: "\u00A0",
    ndash: "–",
    mdash: "—",
    ldquo: "\u201C",
    rdquo: "\u201D",
    lsquo: "\u2018",
    rsquo: "\u2019",
    hellip: "…",
    copy: "©",
    reg: "®",
    trade: "™",
    euro: "€",
    pound: "£",
    yen: "¥",
    cent: "¢",
    deg: "°",
    plusmn: "±",
    times: "×",
    divide: "÷",
    frac12: "½",
    frac14: "¼",
    frac34: "¾",
};

function decodeEntities(s: string): string {
    // First pass: decode numeric and named entities
    let result = s.replace(
        /&(?:#(\d+)|#x([\da-fA-F]+)|([a-zA-Z]\w*));/g,
        (orig: string, dec?: string, hex?: string, name?: string) => {
            if (dec) return String.fromCodePoint(parseInt(dec, 10));
            if (hex) return String.fromCodePoint(parseInt(hex, 16));
            return NAMED_ENTITIES[name ?? ""] ?? orig;
        }
    );
    // Second pass: decode any remaining HTML entities that might be double-encoded
    result = result
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, "\u00A0");
    return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. AST builder
// ─────────────────────────────────────────────────────────────────────────────

function buildAST(src: string): RootNode {
    const root: RootNode = { type: "root", children: [] };
    const stack: Array<RootNode | ElementNode> = [root];

    for (const tok of tokenise(src)) {
        // stack always has at least `root`, guard for noUncheckedIndexedAccess
        const parent: RootNode | ElementNode | undefined =
            stack[stack.length - 1];
        if (!parent) continue;

        switch (tok.type) {
            case "text":
                if (tok.value.trim() || parent.type !== "root")
                    parent.children.push({ type: "text", value: tok.value });
                break;

            case "cdata":
                parent.children.push({ type: "cdata", value: tok.value });
                break;

            case "comment":
                parent.children.push({ type: "comment", value: tok.value });
                break;

            case "open": {
                const node: ElementNode = {
                    type: "element",
                    name: tok.name,
                    attrs: tok.attrs,
                    children: [],
                };
                parent.children.push(node);
                if (!tok.selfClose) stack.push(node);
                break;
            }

            case "close": {
                for (let j = stack.length - 1; j >= 1; j--) {
                    const s: RootNode | ElementNode | undefined = stack[j];
                    // RootNode has no `name`; only ElementNode can match a close tag
                    if (s?.type === "element" && s.name === tok.name) {
                        stack.length = j;
                        break;
                    }
                }
                break;
            }
            // xmldecl, doctype, pi → skip
        }
    }

    return root;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Renderer
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_OPTIONS: Options = {
    tableStyle: "pipe",
    headingTags: ["h1", "h2", "h3", "h4", "h5", "h6", "title"],
    listTags: ["li", "item"],
    codeTags: ["code", "pre"],
    blockTags: [
        "p",
        "div",
        "section",
        "article",
        "blockquote",
        "para",
        "paragraph",
        "description",
        "desc",
        "summary",
        "abstract",
        "body",
        "content",
        "note",
        "warning",
        "caution",
        "tip",
        "important",
        "info",
    ],
    inlineTags: [
        "span",
        "a",
        "em",
        "strong",
        "b",
        "i",
        "u",
        "s",
        "small",
        "big",
        "sub",
        "sup",
        "abbr",
        "acronym",
        "cite",
        "dfn",
        "kbd",
        "samp",
        "var",
        "font",
        "label",
    ],
    keepAttrs: false,
    unknownBlock: true,
};

function collectText(node: ASTNode): string {
    if (node.type === "text") return node.value;
    if (node.type === "cdata") return node.value;
    if (!("children" in node)) return "";
    return node.children.map(collectText).join("");
}

function isTable(node: ElementNode): boolean {
    return (
        node.name === "table" ||
        (node.children.length > 0 &&
            node.children.every(
                (c) =>
                    c.type === "element" &&
                    (c.name === "row" || c.name === "tr")
            ))
    );
}

function isList(node: ElementNode): boolean {
    return ["ul", "ol", "list", "items", "menu", "steps"].includes(node.name);
}

function isOrdered(node: ElementNode): boolean {
    return (
        node.name === "ol" ||
        node.attrs["type"] === "ordered" ||
        node.attrs["ordered"] === "true"
    );
}

// ── Fast HTML table parser (for CDATA table content) ─────────────────────────

function stripTags(s: string): string {
    // Strip tags before decoding entities. MFDS escapes comparison signs in the
    // text, so decoding first turns "&lt; 15" into the start of a fake tag.
    const stripped = s
        .replace(/<\/(p|div|br)\s*>/gi, " ")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<sup[^>]*>([^<]*)<\/sup>/gi, "^$1") // superscript: <sup>2</sup> → ^2
        .replace(/<sub[^>]*>([^<]*)<\/sub>/gi, "_$1") // subscript: <sub>2</sub> → _2
        .replace(/<[^>]*>/g, "");
    return decodeEntities(stripped).replace(/\s+/g, " ").trim();
}

function parseHtmlTable(html: string, opts: Options): string {
    const rowRe = /<tr[\s>][^]*?<\/tr>/gi;
    const cellRe = /<t[dh][\s>][^]*?<\/t[dh]>/gi;

    const matrix: string[][] = [];
    let rowMatch: RegExpExecArray | null;

    while ((rowMatch = rowRe.exec(html)) !== null) {
        const cells: string[] = [];
        let cellMatch: RegExpExecArray | null;
        const rowHtml = rowMatch[0];
        cellRe.lastIndex = 0;
        while ((cellMatch = cellRe.exec(rowHtml)) !== null) {
            // Strip tags and normalize whitespace
            const cellContent = stripTags(cellMatch[0])
                .replace(/\|/g, "\\|")
                .replace(/\n+/g, " ")
                .trim();
            cells.push(cellContent);
        }
        if (cells.length > 0) matrix.push(cells);
    }

    if (matrix.length === 0) return "";

    if (opts.tableStyle === "html") {
        return [
            "<table>",
            ...matrix.map(
                (row) => `<tr>${row.map((c) => `<td>${c}</td>`).join("")}</tr>`
            ),
            "</table>",
        ].join("\n");
    }

    const cols = Math.max(...matrix.map((r) => r.length));
    // Calculate widths based on content, but cap at reasonable max

    const pipeRow = (cells: string[]): string =>
        `| ${Array.from({ length: cols }, (_, i) => {
            const content = (cells[i] ?? "").trim();
            // Don't pad excessively - just add minimal spacing
            return content;
        }).join(" | ")} |`;

    const sepRow = (): string =>
        `| ${Array.from({ length: cols }, (_, i) => {
            const w = Math.max(3, (matrix[0]?.[i] ?? "").trim().length);
            return "-".repeat(w);
        }).join(" | ")} |`;

    const firstRow = matrix[0] ?? [];
    return [pipeRow(firstRow), sepRow(), ...matrix.slice(1).map(pipeRow)].join(
        "\n"
    );
}

// ── Table renderer (for XML-native tables) ────────────────────────────────────

function renderTable(node: ElementNode, opts: Options): string {
    const rows: ElementNode[] = [];
    for (const child of node.children) {
        if (child.type !== "element") continue;
        if (["thead", "tbody", "tfoot"].includes(child.name)) {
            for (const sub of child.children) {
                if (sub.type === "element") rows.push(sub);
            }
        } else if (child.name === "tr" || child.name === "row") {
            rows.push(child);
        }
    }
    if (rows.length === 0) return "";

    if (opts.tableStyle === "html") {
        const lines = ["<table>"];
        for (const row of rows) {
            lines.push("<tr>");
            for (const cell of row.children.filter(
                (c): c is ElementNode => c.type === "element"
            )) {
                const tag = cell.name === "th" ? "th" : "td";
                lines.push(
                    `<${tag}>${renderChildren(cell, opts).trim()}</${tag}>`
                );
            }
            lines.push("</tr>");
        }
        lines.push("</table>");
        return lines.join("\n");
    }

    const matrix = rows.map((row) =>
        row.children
            .filter((c): c is ElementNode => c.type === "element")
            .map((c) =>
                collectText(c)
                    .trim()
                    .replace(/\|/g, "\\|")
                    .replace(/\n+/g, " ")
                    .replace(/\s+/g, " ")
            )
    );

    const cols = Math.max(...matrix.map((r) => r.length));
    const header: string[] = matrix[0] ?? [];

    // Calculate widths based on header and content
    const widths = Array.from({ length: cols }, (_, ci) =>
        Math.max(3, Math.min(50, (header[ci] ?? "").trim().length))
    );

    const row = (cells: string[]): string =>
        `| ${cells.map((c) => (c ?? "").trim()).join(" | ")} |`;

    const sep = (): string =>
        `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;

    return [row(header), sep(), ...matrix.slice(1).map(row)].join("\n");
}

// ── List renderer ─────────────────────────────────────────────────────────────

function renderList(node: ElementNode, opts: Options, depth = 0): string {
    const ordered = isOrdered(node);
    const pad = "  ".repeat(depth);
    const lines: string[] = [];
    let counter = 1;

    for (const child of node.children) {
        if (child.type !== "element") continue;
        const bullet = ordered ? `${counter++}.` : "-";

        const nestedList = child.children.find(
            (c): c is ElementNode => c.type === "element" && isList(c)
        );
        const textNode = {
            ...child,
            children: child.children.filter((c) => !isList(c as ElementNode)),
        };
        const itemText = renderChildren(textNode, opts).trim();

        lines.push(`${pad}${bullet} ${itemText}`);
        if (nestedList) lines.push(renderList(nestedList, opts, depth + 1));
    }

    return lines.join("\n");
}

// ── isBlockElement ────────────────────────────────────────────────────────────

function isBlockElement(name: string, opts: Options): boolean {
    if (opts.headingTags.includes(name)) return true;
    if (opts.blockTags.includes(name)) return true;
    if (opts.codeTags.includes(name)) return name === "pre";
    if (opts.listTags.includes(name)) return true;
    if (opts.inlineTags.includes(name)) return false;
    if (["ul", "ol", "list", "items", "menu", "steps"].includes(name))
        return true;
    if (["table", "blockquote", "hr", "br"].includes(name)) return true;
    if (
        [
            "section",
            "article",
            "aside",
            "header",
            "footer",
            "main",
            "nav",
            "figure",
            "fieldset",
            "details",
        ].includes(name)
    )
        return true;
    return opts.unknownBlock;
}

// ── Core renderer ─────────────────────────────────────────────────────────────

function renderNode(
    node: ASTNode,
    opts: Options,
    ctx: RenderCtx = { depth: 0 }
): string {
    if (node.type === "text") {
        return /^\s*$/.test(node.value) ? "" : node.value;
    }

    if (node.type === "cdata") {
        const content = node.value.trim();
        if (!content) return "";

        const parentTagName = ctx.parentTagName ?? "";

        if (parentTagName === "table") {
            return parseHtmlTable(content, opts);
        }

        if (
            parentTagName === "p" ||
            parentTagName === "para" ||
            parentTagName === ""
        ) {
            return content;
        }

        // Generic XML-like CDATA: try to render as sub-tree, fall back to code fence
        if (content.trimStart().startsWith("<")) {
            try {
                const rendered = renderRoot(buildAST(content), opts);
                if (rendered) return rendered;
            } catch {
                /* fall through */
            }
            return `\`\`\`html\n${content}\n\`\`\``;
        }
        return content;
    }

    if (node.type === "comment") return "";
    if (node.type !== "element") return "";

    const { name, attrs } = node;

    // ── ARTICLE: title attr → heading ─────────────────────────────────────────
    if (name === "article") {
        const parts: string[] = [];
        if (attrs["title"]) parts.push(`### ${attrs["title"]}`);
        const body = renderChildren(node, opts, ctx);
        if (body) parts.push(body);
        return parts.join("\n\n");
    }

    // ── PARAGRAPH delegates to its tagName attr ────────────────────────────────
    if (name === "paragraph") {
        return renderChildren(node, opts, ctx);
    }

    // ── Headings ───────────────────────────────────────────────────────────────
    if (opts.headingTags.includes(name)) {
        const m = /^h([1-6])$/.exec(name);
        const level = m ? parseInt(m[1]!, 10) : 2;
        return `${"#".repeat(level)} ${collectText(node).trim()}`;
    }

    // ── Table ──────────────────────────────────────────────────────────────────
    if (isTable(node)) return renderTable(node, opts);

    // ── List container ─────────────────────────────────────────────────────────
    if (isList(node)) return renderList(node, opts);

    // ── List item ──────────────────────────────────────────────────────────────
    if (opts.listTags.includes(name)) {
        return `- ${renderChildren(node, opts).trim()}`;
    }

    // ── Code / pre ─────────────────────────────────────────────────────────────
    if (opts.codeTags.includes(name)) {
        const raw = collectText(node);
        const lang: string = attrs["language"] ?? attrs["lang"] ?? "";
        if (name === "pre" || raw.includes("\n")) {
            return `\`\`\`${lang}\n${raw.trimEnd()}\n\`\`\``;
        }
        const tick = raw.includes("`") ? "``" : "`";
        return `${tick}${raw}${tick}`;
    }

    // ── Blockquote ─────────────────────────────────────────────────────────────
    if (name === "blockquote") {
        return renderChildren(node, opts)
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n");
    }

    // ── HR / BR ────────────────────────────────────────────────────────────────
    if (name === "hr") return "---";
    if (name === "br") return "  \n";

    // ── Inline elements ────────────────────────────────────────────────────────
    if (opts.inlineTags.includes(name)) {
        const inner = renderChildren(node, opts);
        if (name === "strong" || name === "b") return `**${inner}**`;
        if (name === "em" || name === "i") return `*${inner}*`;
        if (name === "u") return `__${inner}__`;
        if (name === "s") return `~~${inner}~~`;
        if (name === "sup") return `<sup>${inner}</sup>`;
        if (name === "sub") return `<sub>${inner}</sub>`;
        if (name === "a") {
            const href = attrs["href"] ?? "";
            const title = attrs["title"] ? ` "${attrs["title"]}"` : "";
            return `[${inner}](${href}${title})`;
        }
        if (name === "code") return `\`${inner}\``;
        return inner;
    }

    // ── Block paragraph elements ───────────────────────────────────────────────
    if (opts.blockTags.includes(name)) {
        return renderChildren(node, opts).trim();
    }

    // ── Unknown ────────────────────────────────────────────────────────────────
    return opts.unknownBlock
        ? renderChildren(node, opts).trim()
        : renderChildren(node, opts);
}

function renderChildren(
    node: ElementNode | RootNode,
    opts: Options,
    ctx?: RenderCtx
): string {
    const parts: string[] = [];
    let inline = "";

    const flushInline = (): void => {
        const t = inline.trim();
        if (t) parts.push(t);
        inline = "";
    };

    for (const child of node.children) {
        if (child.type === "text") {
            inline += renderNode(child, opts, ctx);
            continue;
        }
        if (child.type === "cdata") {
            flushInline();
            const cdataCtx: RenderCtx = {
                depth: ctx?.depth ?? 0,
                parentTagName:
                    node.type === "element"
                        ? (node.attrs["tagname"] ?? node.attrs["tagName"] ?? "")
                        : "",
            };
            parts.push(renderNode(child, opts, cdataCtx));
            continue;
        }
        if (child.type === "comment") continue;
        if (child.type !== "element") continue;

        const block = isBlockElement(child.name, opts);
        const rendered = renderNode(child, opts, ctx);
        if (rendered === "") continue;

        if (block) {
            flushInline();
            parts.push(rendered);
        } else {
            inline += rendered;
        }
    }

    flushInline();
    return parts.join("\n\n");
}

function renderRoot(root: RootNode, opts: Options): string {
    return renderChildren(root, opts)
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Public entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Convert an XML string to Markdown.
 *
 * @param xml     Raw XML string
 * @param options Partial<Options> — overrides DEFAULT_OPTIONS
 * @returns       Markdown string
 */
export function xmlToMarkdown(
    xml: string,
    options: Partial<Options> = {}
): string {
    const opts: Options = { ...DEFAULT_OPTIONS, ...options };

    // Normalise tag-name arrays to lowercase for O(n) includes()
    const arrayKeys = [
        "headingTags",
        "listTags",
        "codeTags",
        "blockTags",
        "inlineTags",
    ] as const;
    for (const k of arrayKeys) {
        opts[k] = (opts[k] ?? []).map((s: string) => s.toLowerCase());
    }

    return renderRoot(buildAST(xml), opts);
}
