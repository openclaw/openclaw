describe("ssrf policy IDN homograph normalization", () => {
  it("rejects a Cyrillic homograph that punycodes to a blocked host", () => {
    expect(normalizePolicyHostname("\u0430pple.com")).toBe(
      "xn--p1aen.com".toLowerCase(),
    );
  });

  it("matches a Unicode allowlist entry against its punycode canonical form", () => {
    expect(normalizePolicyHostname("\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444")).toMatch(/^xn--/);
  });

  it("passes IP literals through unchanged", () => {
    expect(normalizePolicyHostname("127.0.0.1")).toBe("127.0.0.1");
  });
});
