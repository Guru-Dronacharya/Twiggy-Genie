import { afterEach, describe, expect, it } from "vitest";
import { getSafeTestDatabaseUrl } from "../helpers/testDb";

describe("test database safety guard", () => {
  const origTest = process.env.TEST_DATABASE_URL;
  const origDev = process.env.DATABASE_URL;

  afterEach(() => {
    if (origTest === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = origTest;
    if (origDev === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = origDev;
  });

  it("refuses to run when TEST_DATABASE_URL is missing", () => {
    delete process.env.TEST_DATABASE_URL;
    expect(() => getSafeTestDatabaseUrl()).toThrow(/TEST_DATABASE_URL is not set/);
  });

  it("refuses to run when TEST_DATABASE_URL matches DATABASE_URL", () => {
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/twiggy_test";
    process.env.TEST_DATABASE_URL = "postgresql://u:p@localhost:5432/twiggy_test";
    expect(() => getSafeTestDatabaseUrl()).toThrow(/same database as DATABASE_URL/);
  });

  it("refuses to run when database name does not end in test", () => {
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/twiggy_dev";
    process.env.TEST_DATABASE_URL = "postgresql://u:p@localhost:5432/twiggy_prod";
    expect(() => getSafeTestDatabaseUrl()).toThrow(/does not end with "test"/);
  });

  it("allows a separate database whose name ends with test", () => {
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/twiggy_dev";
    process.env.TEST_DATABASE_URL = "postgresql://u:p@localhost:5433/twiggy_test";
    expect(getSafeTestDatabaseUrl()).toBe("postgresql://u:p@localhost:5433/twiggy_test");
  });
});
