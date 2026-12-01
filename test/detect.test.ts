// detect.ts 的纯函数：classifyEnvEntry 的 kind 判定（#413）——isolation.services 只内置 postgres / redis，
// 能映射的键填 kind，给 onboard / doctor 的「改成 services + internal」提示用。
// Pure functions of detect.ts: classifyEnvEntry's kind (#413) — isolation.services ships only postgres / redis,
// and keys that map get a kind, feeding the "switch to services + internal" hint in onboard / doctor.
import { describe, expect, it } from "vitest";
import { classifyEnvEntry } from "../src/detect.ts";

describe("classifyEnvEntry", () => {
  it("postgres / redis 的 URL 填 kind（含 postgresql、rediss 和 +驱动 后缀），其他服务不填", () => {
    expect(classifyEnvEntry("DATABASE_URL", "postgres://u:p@localhost:5432/app")).toEqual({ key: "DATABASE_URL", perTicketDb: true, kind: "postgres" });
    expect(classifyEnvEntry("ANALYTICS_URL", "postgresql+asyncpg://u:p@127.0.0.1:5433/x")).toEqual({ key: "ANALYTICS_URL", perTicketDb: true, kind: "postgres" });
    expect(classifyEnvEntry("REDIS_URL", "redis://localhost:6379/0")).toEqual({ key: "REDIS_URL", perTicketDb: false, kind: "redis" });
    expect(classifyEnvEntry("CACHE_URL", "rediss://localhost:6379")).toEqual({ key: "CACHE_URL", perTicketDb: false, kind: "redis" });
    expect(classifyEnvEntry("MONGO_URL", "mongodb://localhost:27017/crm")).toEqual({ key: "MONGO_URL", perTicketDb: true });
    expect(classifyEnvEntry("MYSQL_URL", "mysql://localhost:3306/db")).toEqual({ key: "MYSQL_URL", perTicketDb: true });
  });

  it("没有 scheme 的变量不填 kind（DB_NAME 这类库名变量、裸主机名）", () => {
    expect(classifyEnvEntry("REPORT_DB_NAME", "report")).toEqual({ key: "REPORT_DB_NAME", perTicketDb: true });
    expect(classifyEnvEntry("REPORT_DB_HOST", "localhost")).toEqual({ key: "REPORT_DB_HOST", perTicketDb: false });
  });
});
