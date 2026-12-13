import { describe, expect, it } from "vitest";
import { STAR_URL } from "./starLink";
import { t, setLang } from "../i18n/i18n";

describe("star link", () => {
  it("points at the GitHub repository over https", () => {
    const u = new URL(STAR_URL);
    expect(u.protocol).toBe("https:");
    expect(u.hostname).toBe("github.com");
    expect(u.pathname).toBe("/YoungMins/ymux");
  });

  it("has a label and tooltip in every language", () => {
    for (const lang of [
      "en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi",
    ] as const) {
      setLang(lang);
      expect(t("workspace.star")).not.toBe("workspace.star");
      expect(t("workspace.starTitle")).not.toBe("workspace.starTitle");
    }
    setLang("en");
  });
});
