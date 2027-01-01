import { describe, it, expect } from "vitest";

import { xmlToMarkdown } from "@/xmltools";

// Import XML files as raw strings
import aXml from "./markdowntestdata/a.xml?raw";
import bXml from "./markdowntestdata/b.xml?raw";

describe("xmlToMarkdown", () => {
    it("should convert a.xml (사용상의주의사항) to markdown", () => {
        const markdown = xmlToMarkdown(aXml);
        // Basic checks
        expect(markdown).toContain("# 1. 경고");
        expect(markdown).toContain("중대한 심혈관 사례");
        expect(markdown).not.toContain("<![CDATA[");
        expect(markdown).not.toContain("<PARAGRAPH");
    });

    it("should convert b.xml (용법용량) with tables to markdown", () => {
        const markdown = xmlToMarkdown(bXml);
        // Basic checks
        expect(markdown).toContain("1일 1회 오전에 경구 투여한다");
        expect(markdown).not.toContain("<![CDATA[");
        expect(markdown).not.toContain("<tbody>");

        // Should have table converted to markdown table
        expect(markdown).toContain("|");
        expect(markdown).toContain("환자연령");
        expect(markdown).toContain("권장초기용량");
    });

    it("should keep escaped comparison signs in table cells", () => {
        // Rows of the renal dosing table in the Baraclude permit (200605262)
        const markdown = xmlToMarkdown(
            '<DOC><PARAGRAPH tagName="table"><![CDATA[<tbody>' +
                "<tr><td><p>크레아티닌 청소율(mL/min)</p></td><td><p>엔테카비르 용량</p></td></tr>" +
                "<tr><td><p>30 - &lt;50</p></td><td><p>1일1회 0.25 mg <sup>a</sup></p></td></tr>" +
                "<tr><td><p>&lt;10, 혈액투석</p></td><td><p>1일1회 0.05 mg</p></td></tr>" +
                "</tbody>]]></PARAGRAPH></DOC>"
        );
        expect(markdown).toContain("| 30 - <50 | 1일1회 0.25 mg ^a |");
        expect(markdown).toContain("| <10, 혈액투석 | 1일1회 0.05 mg |");
    });
});
