import { chromium } from "playwright-core";
import assert from "node:assert/strict";
export async function browserCheck() {
  const b = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await b.newPage();
    page.on("pageerror", (e) => console.log("Browser error", e.message));
    page.on("console", (m) => {
      if (m.type() === "error") console.log("Browser", m.text().slice(0, 180));
    });
    page.setDefaultTimeout(18000);
    await page.goto("http://localhost:7777/");
    await page.fill("#login [name=email]", "guest@example.test");
    await page.fill("#login [name=password]", "fixture-only-password");
    await page.click("#login button");
    await page.click("#fleet button");
    await page.waitForSelector("dialog article");
    await page.click("dialog .tools button");
    await page.getByRole("button", { name: "Console", exact: true }).click();
    await page.waitForSelector("dialog .pty textarea", { state: "attached" });
    await page.getByText("Connected · tenant").waitFor();
    await page.keyboard.type("echo $((6789+4321))");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() =>
      document.querySelector(".xterm-rows")?.textContent.includes("11110"),
    );
    for (const [name, locator] of [
      ["Overview", "canvas"],
      ["Files", "input[type=file]"],
      ["Network", "h3"],
      ["Backups", "input"],
      ["Settings", "input"],
      ["Activity", ".line"],
    ]) {
      await page.locator("dialog nav").getByText(name, { exact: true }).click();
      await page
        .locator("dialog section " + locator)
        .first()
        .waitFor();
      assert.equal(await page.locator("dialog .message").textContent(), "");
    }
    console.log("Browser terminal and tabs passed");
  } finally {
    await b.close();
  }
}
