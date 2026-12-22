import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dnsRecords, domainStatus, DOMAIN_PENDING_MS, normalizeDomainName, primaryChanges, primaryDomain, removalChanges, stagingStatus } from "./publishing.js";
import { checkAnalyticsId } from "./analytics.js";

const at = (minutesAgo: number, now = Date.parse("2026-12-09T12:00:00Z")) => new Date(now - minutesAgo * 60_000).toISOString();

describe("normalizeDomainName", () => {
  it("strips protocol, path, case and a trailing dot", () => {
    assert.deepEqual(normalizeDomainName(" https://Shop.Example.com/about "), "shop.example.com");
    assert.deepEqual(normalizeDomainName("example.com."), "example.com");
  });

  it("refuses things that aren't domains, and Vercel addresses", () => {
    assert.throws(() => normalizeDomainName(""), { message: new RegExp("Enter a domain") });
    assert.throws(() => normalizeDomainName("localhost"), { message: new RegExp("isn’t a domain") });
    assert.throws(() => normalizeDomainName("-bad.example.com"), { message: new RegExp("isn’t a domain") });
    assert.throws(() => normalizeDomainName("example.c0m"), { message: new RegExp("isn’t a domain") });
    assert.throws(() => normalizeDomainName("site.vercel.app"), { message: new RegExp("Vercel provides") });
  });
});

describe("domainStatus", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  it("is valid once verified and pointing at Vercel", () => {
    assert.deepEqual(domainStatus({ verified: true, misconfigured: false, addedAt: at(600, now) }, now), "valid");
  });
  it("waits for DNS for an hour, then reads as invalid", () => {
    assert.deepEqual(domainStatus({ verified: true, misconfigured: true, addedAt: at(5, now) }, now), "pending");
    assert.deepEqual(domainStatus({ verified: false, misconfigured: false, addedAt: new Date(now - DOMAIN_PENDING_MS).toISOString() }, now), "invalid");
  });
});

describe("dnsRecords", () => {
  it("asks for an A record on an apex and a CNAME on a subdomain", () => {
    assert.deepEqual(dnsRecords({ name: "example.com", apexName: "example.com", verified: true, misconfigured: true, recommendedIps: ["192.0.2.1", "192.0.2.2"] }), [
      { type: "A", name: "@", value: "192.0.2.1" },
      { type: "A", name: "@", value: "192.0.2.2" }
    ]);
    assert.deepEqual(dnsRecords({ name: "shop.example.com", apexName: "example.com", verified: true, misconfigured: true, recommendedCname: "abc.vercel-dns-017.com." }), [
      { type: "CNAME", name: "shop", value: "abc.vercel-dns-017.com" }
    ]);
  });

  it("never guesses DNS values when Vercel has no recommendation", () => {
    assert.deepEqual(dnsRecords({ name: "example.com", apexName: "example.com", verified: true, misconfigured: true }), []);
  });

  it("adds Vercel's ownership TXT records until verified, and nothing once valid", () => {
    assert.deepEqual(
      dnsRecords({ name: "shop.example.com", apexName: "example.com", verified: false, misconfigured: false, verification: [{ type: "TXT", domain: "_vercel.example.com", value: "vc-domain-verify=shop.example.com,abc" }] })
    , [{ type: "TXT", name: "_vercel", value: "vc-domain-verify=shop.example.com,abc" }]);
    assert.deepEqual(dnsRecords({ name: "example.com", apexName: "example.com", verified: true, misconfigured: false }), []);
  });
});

describe("primary domain", () => {
  const domains = [
    { name: "shop.example.com", redirect: null, addedAt: at(10) },
    { name: "www.example.com", redirect: "example.com", addedAt: at(300) },
    { name: "example.com", redirect: null, addedAt: at(200) }
  ];

  it("is the serving domain others redirect to, else the oldest", () => {
    assert.deepEqual(primaryDomain(domains), "example.com");
    assert.deepEqual(primaryDomain([{ name: "b.example.com", redirect: null, addedAt: at(1) }, { name: "a.example.com", redirect: null, addedAt: at(2) }]), "a.example.com");
    assert.deepEqual(primaryDomain([]), null);
  });

  it("moves the redirects when another domain becomes primary", () => {
    assert.deepEqual(primaryChanges(domains, "www.example.com"), [
      { name: "www.example.com", redirect: null },
      { name: "example.com", redirect: "www.example.com" }
    ]);
    assert.deepEqual(primaryChanges(domains, "shop.example.com"), [
      { name: "www.example.com", redirect: "shop.example.com" },
      { name: "example.com", redirect: "shop.example.com" }
    ]);
    assert.deepEqual(primaryChanges(domains, "example.com"), []);
    assert.throws(() => primaryChanges(domains, "other.com"), { message: new RegExp("isn’t one of this site’s domains") });
  });

  it("moves the domains that redirected to the old primary before the old primary", () => {
    const chain = [
      { name: "example.com", redirect: null, addedAt: at(300) },
      { name: "www.example.com", redirect: "example.com", addedAt: at(200) },
      { name: "shop.example.com", redirect: null, addedAt: at(10) }
    ];
    assert.deepEqual(primaryChanges(chain, "shop.example.com"), [
      { name: "www.example.com", redirect: "shop.example.com" },
      { name: "example.com", redirect: "shop.example.com" }
    ]);
  });

  it("points the domains that redirected to a removed domain at the oldest of them", () => {
    assert.deepEqual(removalChanges(domains, "example.com"), [{ name: "www.example.com", redirect: null }]);
    const many = [
      { name: "example.com", redirect: null, addedAt: at(400) },
      { name: "b.example.com", redirect: "example.com", addedAt: at(100) },
      { name: "a.example.com", redirect: "example.com", addedAt: at(300) }
    ];
    assert.deepEqual(removalChanges(many, "example.com"), [
      { name: "a.example.com", redirect: null },
      { name: "b.example.com", redirect: "a.example.com" }
    ]);
    assert.deepEqual(removalChanges(many, "b.example.com"), []);
  });
});

describe("stagingStatus", () => {
  it("follows the newest production deployment", () => {
    assert.deepEqual(stagingStatus([]), "none");
    assert.deepEqual(stagingStatus([{ state: "BUILDING" }, { state: "READY" }]), "building");
    assert.deepEqual(stagingStatus([{ state: "READY" }]), "live");
    assert.deepEqual(stagingStatus([{ state: "ERROR" }, { state: "READY" }]), "failed");
  });
});

describe("checkAnalyticsId", () => {
  it("cleans an ID into the provider's shape, or says what's wrong", () => {
    assert.deepEqual(checkAnalyticsId("ga4", " g-7q2k4m1xpl "), { id: "G-7Q2K4M1XPL", problem: null });
    assert.deepEqual(checkAnalyticsId("ga4", "UA-12345-1"), { id: null, problem: "A Measurement ID looks like G-XXXXXXXXXX." });
    assert.deepEqual(checkAnalyticsId("plausible", "https://Example.com/blog"), { id: "example.com", problem: null });
    assert.deepEqual(checkAnalyticsId("plausible", "my site"), { id: null, problem: "Enter the domain only, like example.com." });
    assert.deepEqual(checkAnalyticsId("fathom", "abcdefgh"), { id: "ABCDEFGH", problem: null });
    assert.deepEqual(checkAnalyticsId("fathom", ""), { id: null, problem: null });
  });
});
