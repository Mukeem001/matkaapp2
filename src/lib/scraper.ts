import * as cheerio from "cheerio";
import { eq, and } from "drizzle-orm";
import { format } from "date-fns";
import axios from "axios";
import * as http from "http";
import * as https from "https";
import { db, marketsTable, scraperLogsTable, resultsTable } from "@workspace/db";
import { getTodayDateIST, isMarketClosedForResult } from "./date-utils";
import {
  chooseDpBossResult,
  getFinalResultMismatchMessage,
  hasCompleteMarketResult,
  shouldMarkMarketResultFinal,
} from "./market-result-sync.js";

let puppeteer: any = null;

try {
  puppeteer = require("puppeteer");
} catch {
  // Puppeteer not available - will use axios fallback
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// ========== LOG HELPERS FOR MARKETS1 AND MARKETS2 ==========
const logM1 = (msg: string) => console.log(`[M1] ${msg}`);
const warnM1 = (msg: string) => console.warn(`[M1] WARN: ${msg}`);
const errorM1 = (msg: string) => console.error(`[M1] ERROR: ${msg}`);
const logM2 = (msg: string) => console.log(`[M2] ${msg}`);
const warnM2 = (msg: string) => console.warn(`[M2] WARN: ${msg}`);
const errorM2 = (msg: string) => console.error(`[M2] ERROR: ${msg}`);

function getDpBossResultsUrl(): string {
  const sourceUrl = process.env.DPBOSS_RESULTS_URL?.trim();
  if (!sourceUrl) {
    throw new Error("DPBOSS_RESULTS_URL environment variable is required");
  }

  const parsedUrl = new URL(sourceUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("DPBOSS_RESULTS_URL must use HTTP or HTTPS");
  }

  return sourceUrl;
}

const CHROME_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-software-rasterizer",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--single-process",
  "--no-zygote",
];

const browserLaunchOptions = {
  headless: true,
  ignoreHTTPSErrors: true,
  args: CHROME_ARGS,
  defaultViewport: { width: 1366, height: 768 },
  timeout: 60000,
  // reduces crashes when Render/LB is slow
  protocolTimeout: 120000,
};


let sharedBrowser: any = null;

async function getBrowser(): Promise<any> {
  if (!puppeteer) {
    throw new Error("Puppeteer not available");
  }

  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }

  sharedBrowser = await puppeteer.launch(browserLaunchOptions);
  return sharedBrowser;
}

async function closeBrowser(): Promise<void> {
  if (!sharedBrowser) {
    return;
  }

  try {
    await sharedBrowser.close();
  } catch {
    // ignore close errors
  }

  sharedBrowser = null;
}

if (typeof process !== "undefined") {
  process.on("beforeExit", () => {
    closeBrowser().catch(() => undefined);
  });
  process.on("SIGINT", () => {
    closeBrowser().catch(() => undefined);
    process.exit(0);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isCloudflareBlock(body: string, status?: number): boolean {
  return (
    status === 403 ||
    status === 429 ||
    status === 503 ||
    /Just a moment|Enable JavaScript and cookies|Checking your browser|cf-browser-verification|Cloudflare Ray ID|Please allow access to the website|Checking whether the network connection|turnstile|cf-challenge|cf_clearance/i.test(body)
  );
}






export interface ScrapedResult {
  openResult?: string;
  closeResult?: string;
  jodiResult?: string;
}

interface DpBossScrapedResult extends ScrapedResult {
  source?: "final" | "live";
  state?: "loading";
  finalResultPending?: boolean;
  failureReason?: string;
}

export interface ScrapedResultWithYesterday extends ScrapedResult {
  yesterdayOpenResult?: string;
  yesterdayCloseResult?: string;
  yesterdayJodiResult?: string;
}

// ================= HELPER FUNCTIONS =================
function timeToMinutes(hours: number, minutes: number): number {
  return hours * 60 + minutes;
}

function getCurrentTimeInMinutes(): number {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

// Check if current time is after openTime + 10 minutes
function isAfterOpenWindow(openTime: string): boolean {
  const { hours: openHour, minutes: openMin } = parseTimeString(openTime);
  const openTimeInMinutes = timeToMinutes(openHour, openMin);
  const openWindowEndMinutes = openTimeInMinutes + 10; // 10 min after open
  const currentTimeInMinutes = getCurrentTimeInMinutes();
  
  return currentTimeInMinutes >= openWindowEndMinutes;
}

// Check if current time is after closeTime + 20 minutes (DEPRECATED - kept for backward compatibility)
function isAfterCloseWindow(closeTime: string): boolean {
  const { hours: closeHour, minutes: closeMin } = parseTimeString(closeTime);
  const closeTimeInMinutes = timeToMinutes(closeHour, closeMin);
  const closeWindowEndMinutes = closeTimeInMinutes + 20; // 20 min after close
  const currentTimeInMinutes = getCurrentTimeInMinutes();
  
  return currentTimeInMinutes >= closeWindowEndMinutes;
}

// ================= SCRAPER =================
const SATTA_KING_FAST_URL = "https://satta-king-fast.com/";

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Android 13; Mobile; rv:109.0) Gecko/109.0 Firefox/119.0",
];

const VIEWPORTS = [
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1280, height: 720 },
];

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

let lastRequestTime = 0;

async function fetchUrl(url: string, opts?: { retryCount?: number; forceProxy?: boolean }) {
  const attempts = url.includes("satta-king-fast.com") ? 10 : (opts?.retryCount ? Math.max(1, opts.retryCount) : 4);
  let lastError: unknown;
  let usePuppeteer = true;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      // Add request throttling to avoid rate limiting
      const timeSinceLastRequest = Date.now() - lastRequestTime;
      if (timeSinceLastRequest < 1500) {
        await sleep(1500 - timeSinceLastRequest);
      }
      lastRequestTime = Date.now();

      // Try Puppeteer first (if available)
      if (usePuppeteer) {
        try {
          const browser = await getBrowser();
          let page: any | undefined;

          try {
            page = await browser.newPage();

            // light fingerprint randomization (proxy-free)
            const ua = pick(USER_AGENTS);
            const viewport = pick(VIEWPORTS);

            await page.setUserAgent(ua);
            await page.setExtraHTTPHeaders({
              "Accept-Language": "en-US,en;q=0.9",
              Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
              "Upgrade-Insecure-Requests": "1",
            });
            await page.setCacheEnabled(false);
            await page.setViewport(viewport);
            await page.setDefaultNavigationTimeout(45000);
            await page.setDefaultTimeout(45000);

            const response = await page.goto(url, {
              waitUntil: "networkidle2",
              timeout: 45000,
            });

            const status = response?.status();
            await new Promise(resolve => setTimeout(resolve, 2500));

            let content = await page.content();
            let body = await page.evaluate(() => {
              const doc = document as any;
              return doc.body?.innerText || "";
            }).catch(() => "");

            // If it looks like CF challenge, retry using a less strict navigation strategy
            if (isCloudflareBlock(body, status) || isCloudflareBlock(content, status)) {
              try {
                await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
                await new Promise(resolve => setTimeout(resolve, 2500));
                content = await page.content();
                body = await page.evaluate(() => {
                  const doc = document as any;
                  return doc.body?.innerText || "";
                }).catch(() => "");
              } catch {
                // ignore fallback errors
              }
            }

            if (isCloudflareBlock(body, status) || isCloudflareBlock(content, status)) {
              const snippet = String(body || content || "").slice(0, 250);
              throw new Error(`Cloudflare block detected status=${status} snippet=${snippet}`);
            }

            return { data: content, status } as any;
          } finally {
            if (page) {
              await page.close().catch(() => undefined);
            }
          }
        } catch (puppeteerError: unknown) {
          const errorMsg = String(puppeteerError);
          if (errorMsg.includes("Could not find Chrome") || errorMsg.includes("ENOENT") || errorMsg.includes("Puppeteer not available")) {
            usePuppeteer = false;
            lastError = puppeteerError;
          } else {
            throw puppeteerError;
          }
        }
      }

      // Fallback: Use axios for simple HTTP requests
      if (!usePuppeteer) {
        const ua = pick(USER_AGENTS);
        const referers = [
          "https://google.com",
          "https://www.google.com/search?q=satta+king+results",
          "https://www.bing.com",
          "https://duckduckgo.com",
        ];
        try {
          const response = await axios.get(url, {
            headers: {
              "User-Agent": ua,
              "Accept-Language": "en-US,en;q=0.9,hi;q=0.8",
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
              "Accept-Encoding": "gzip, deflate, br",
              "Cache-Control": "no-cache",
              "Pragma": "no-cache",
              "Referer": pick(referers),
              "Connection": "keep-alive",
              "Upgrade-Insecure-Requests": "1",
              "Sec-Fetch-Dest": "document",
              "Sec-Fetch-Mode": "navigate",
              "Sec-Fetch-Site": "none",
              "Sec-Ch-Ua": '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
              "Sec-Ch-Ua-Mobile": "?0",
              "Sec-Ch-Ua-Platform": '"Windows"',
            },
            timeout: 60000,
            validateStatus: () => true,
            decompress: true,
            maxRedirects: 5,
            httpAgent: new http.Agent({ keepAlive: true }),
            httpsAgent: new https.Agent({ keepAlive: true }),
          });

          // Check for Cloudflare/WAF blocks
          if (isCloudflareBlock(String(response.data || ""), response.status)) {
            // Cloudflare/WAF block detected: retrying wastes time and spams logs.
            throw new Error(`Website blocking requests (CF/WAF) status=${response.status}`);
          }


          if (response.status >= 500) {
            throw new Error(`HTTP ${response.status} - Server Error`);
          }

          if (response.status === 403 && (!response.data || response.data.length < 1000)) {
            const waitTime = attempt * 10000 + Math.floor(Math.random() * 6000);
            if (attempt < attempts) {
              await sleep(waitTime);
              continue;
            }
            throw new Error(`HTTP ${response.status} - Access Denied (likely IP blocked)`);
          }

          return { data: response.data, status: response.status } as any;
        } catch (axiosError: any) {
          lastError = axiosError;
          const errorMsg = String(axiosError?.message || axiosError);
          const is403 = errorMsg.includes("403");
          
          if (attempt < attempts) {
            let delay;
            if (is403) {
              delay = (10000 * attempt) + Math.floor(Math.random() * 8000);
            } else if (errorMsg.includes("timeout") || errorMsg.includes("ECONNRESET")) {
              delay = (4000 * attempt) + Math.floor(Math.random() * 3000);
            } else {
              delay = (2000 * attempt) + Math.floor(Math.random() * 1500);
            }
            await sleep(delay);
          } else {
            throw axiosError;
          }
        }
      }
    } catch (error: unknown) {
      lastError = error;
      await closeBrowser();
      
      if (attempt < attempts) {
        const delay = 2000 * attempt + Math.floor(Math.random() * 1000);
        await sleep(delay);
      } else {
        throw error;
      }
    }
  }

  throw lastError ?? new Error("fetchUrl failed");
}


function normalizeScrapeLine(input: string): string {
  return input
    .replace(/\u00A0/g, " ")
    .replace(/[^A-Z0-9 ]+/gi, " ")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

function parseTwoDigitResult(line: string): ScrapedResult | undefined {
  const cleaned = normalizeScrapeLine(line);
  if (/\bXX\b/.test(cleaned)) {
    return { openResult: "XX", jodiResult: "XX", closeResult: "XX" };
  }
  const match = cleaned.match(/\b(\d{2})\b/);
  if (!match) {
    return undefined;
  }
  const value = match[1];
  return {
    openResult: value[0],
    jodiResult: value,
    closeResult: value[1],
  };
}

function parseSattaMatkaComInNumber(value: string): ScrapedResult | undefined {
  const cleaned = value.trim();
  if (!cleaned || /^loading\.\.\./i.test(cleaned)) {
    return undefined;
  }

  if (/\bXX\b/i.test(cleaned)) {
    return { openResult: "XX", jodiResult: "XX", closeResult: "XX" };
  }

  const fullMatch = cleaned.match(/^(\d{1,3})-(\d{1,3})-(\d{1,3})$/);
  if (fullMatch) {
    return {
      openResult: fullMatch[1],
      jodiResult: fullMatch[2],
      closeResult: fullMatch[3],
    };
  }

  const partialMatch = cleaned.match(/^(\d{1,3})-(\d{1,3})$/);
  if (partialMatch) {
    return {
      openResult: partialMatch[1],
      jodiResult: partialMatch[2],
    };
  }

  const spacedMatch = cleaned.match(/^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})$/);
  if (spacedMatch) {
    return {
      openResult: spacedMatch[1],
      jodiResult: spacedMatch[2],
      closeResult: spacedMatch[3],
    };
  }

  return undefined;
}

function parseDpBossResult(value: string): ScrapedResult | undefined {
  const cleaned = value.trim();
  if (!cleaned || /^(?:loading\.\.\.|-+|\*+)$/.test(cleaned)) {
    return undefined;
  }

  const match = cleaned.match(/^(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?$/);
  if (!match) {
    return undefined;
  }

  return {
    openResult: normalizeResultField(match[1], { fallback: "XX", maxLength: 3 }),
    jodiResult: normalizeResultField(match[2], { fallback: "XX", maxLength: 2 }),
    ...(match[3]
      ? { closeResult: normalizeResultField(match[3], { fallback: "XX", maxLength: 3 }) }
      : {}),
  };
}
function normalizeMarketNameForMatch(name: string): string {
  return normalizeScrapeLine(name)
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeDpBossMarketName(name: string): string {
  return normalizeMarketNameForMatch(name).replace(/\bMADHUR\b/g, "MADHURI");
}

function isSattaMatkaMarketMatch(cleanLine: string, cleanMarket: string): boolean {
  // STRICT matching: Must be exact match ONLY
  // Do NOT allow partial matches like "KALYAN" matching "KALYAN MORNING"
  // This prevents duplicate results for different market variations
  return cleanLine === cleanMarket;
}

export async function scrapeDpBossTax(
  marketName: string,
  opts?: { forceProxy?: boolean; allowFinalResult?: boolean }
): Promise<DpBossScrapedResult> {
  const sourceUrl = getDpBossResultsUrl();
  try {
    logM1(`Scraping ${sourceUrl} for: "${marketName}"`);
    const response = await fetchUrl(sourceUrl, opts);
    const $ = cheerio.load(response.data);
    const target = normalizeDpBossMarketName(marketName);
    let finalResult: ScrapedResult | undefined;

    const parseFinalResultSection = () => {
      const tktValBlocks = $(".tkt-val > div").toArray();
      for (const block of tktValBlocks) {
        const heading = $(block).find("h4").first().text().trim();
        if (normalizeDpBossMarketName(heading) !== target) continue;

        const value = $(block).find("span").first().text().trim();
        const parsed = parseDpBossResult(value);
        if (parsed) {
          logM1(`DPBOSS final result for ${marketName}: ${value}`);
          return { ...parsed, source: "final" as const };
        }
      }

      return undefined;
    };

    if (opts?.allowFinalResult) {
      const parsedFinalResult = parseFinalResultSection();
      if (parsedFinalResult) {
        if (hasCompleteMarketResult(parsedFinalResult)) return parsedFinalResult;
        finalResult = parsedFinalResult;
        warnM1(`DPBoss final result for ${marketName} is incomplete; checking live result as a provisional fallback`);
      } else {
        logM1(`No final result block found in dpboss.tkt-val for ${marketName}`);
      }
    }

    // Only read the current live-result widget. The page also contains
    // historical charts and guessing sections with older full results.
    let liveResult: ScrapedResult | undefined;
    let liveState: "loading" | undefined;
    let liveFailureReason: string | undefined;
    for (const row of $(".liv-rslt .h8").toArray()) {
      const name = $(row).text().trim();
      if (normalizeDpBossMarketName(name) !== target) {
        continue;
      }

      const value = $(row).nextAll(".h9").first().text().trim();
      const parsed = parseDpBossResult(value);
      if (parsed) {
        logM1(`DPBOSS live result for ${marketName}: ${value}`);
        liveResult = parsed;
        break;
      }

      logM1(`DPBOSS live result for ${marketName} is not ready: ${value || "loading"}`);
      if (!value || /^(?:loading(?:\.{0,3})?|[-*]+)$/i.test(value)) {
        liveState = "loading";
      } else {
        liveFailureReason = `DPBoss returned an unrecognized live result for "${marketName}": "${value}"`;
      }
      break;
    }

    const selectedResult = chooseDpBossResult(finalResult, liveResult);
    if (selectedResult) {
      return {
        ...selectedResult.result,
        source: selectedResult.source,
        finalResultPending: selectedResult.finalResultPending,
      };
    }

    if (liveState) {
      return { source: "live", state: liveState };
    }

    if (liveFailureReason) {
      return { failureReason: liveFailureReason };
    }

    logM1(`No current DPBOSS live row found for ${marketName}`);
    return {
      failureReason: `No current DPBoss live result row matched market "${marketName}"${opts?.allowFinalResult ? "; no final result was available either" : ""}`,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    errorM1(`Error fetching ${sourceUrl} for ${marketName}: ${errorMsg}`);
    return { failureReason: `Could not fetch or parse DPBoss results: ${errorMsg}` };
  }
}

function findSattaKingFastMarketResult($: cheerio.CheerioAPI, marketName: string): ScrapedResult {
  const cleanMarket = normalizeScrapeLine(marketName);
  const rows = $("tr.game-result").toArray();
  
  // STEP 1: Try exact match first
  for (const row of rows) {
    const $row = $(row);
    const marketText = $row.find("h3.game-name").first().text().trim();
    if (!marketText) continue;

    const cleanRowMarket = normalizeScrapeLine(marketText);
    const isExactMatch = cleanRowMarket === cleanMarket || (` ${cleanRowMarket} `).includes(` ${cleanMarket} `);

    if (isExactMatch) {
      const todayValue = $row.find("td.today-number h3").first().text().trim() ||
        $row.find("td.today-number").first().text().trim();

      if (todayValue) {
        const candidate = parseTwoDigitResult(todayValue);
        if (candidate) {
          return candidate;
        }
      }
    }
  }

  // STEP 2: Try fuzzy/partial match (if exact match fails)
  const marketWords = cleanMarket.split(/\s+/).filter(w => w.length > 0);
  if (marketWords.length === 0) return {};

  for (const row of rows) {
    const $row = $(row);
    const marketText = $row.find("h3.game-name").first().text().trim();
    if (!marketText) continue;

    const cleanRowMarket = normalizeScrapeLine(marketText);
    const lineWords = cleanRowMarket.split(/\s+/);

    // Check if all words from market name exist in this line (in order)
    let allWordsFound = true;
    let lastIndex = -1;
    
    for (const marketWord of marketWords) {
      const foundIndex = lineWords.slice(lastIndex + 1).findIndex(w => w === marketWord);
      if (foundIndex === -1) {
        allWordsFound = false;
        break;
      }
      lastIndex += foundIndex + 1;
    }

    if (allWordsFound) {
      const todayValue = $row.find("td.today-number h3").first().text().trim() ||
        $row.find("td.today-number").first().text().trim();

      if (todayValue) {
        const candidate = parseTwoDigitResult(todayValue);
        if (candidate) {
          return candidate;
        }
      }
    }
  }

  return {};
}

function findMarketResult(lines: string[], marketName: string): ScrapedResult {
  const cleanMarket = normalizeScrapeLine(marketName);

  // STEP 1: Try exact match first
  for (let i = 0; i < lines.length; i++) {
    const line = normalizeScrapeLine(lines[i]);
    if (!line) continue;

    // Match only exact market name (word boundaries)
    const isExactMatch = line === cleanMarket || (` ${line} `).includes(` ${cleanMarket} `);

    if (isExactMatch) {
      // Look in next 6 lines for result
      for (let j = i; j < i + 6 && j < lines.length; j++) {
        const result = parseTwoDigitResult(lines[j]);
        if (result) {
          return result;
        }
      }
    }
  }

  // STEP 2: Try fuzzy/partial match (if exact match fails)
  const marketWords = cleanMarket.split(/\s+/).filter(w => w.length > 0);
  if (marketWords.length === 0) return {};

  for (let i = 0; i < lines.length; i++) {
    const line = normalizeScrapeLine(lines[i]);
    if (!line) continue;

    const lineWords = line.split(/\s+/);

    // Check if all words from market name exist in this line (in order)
    let allWordsFound = true;
    let lastIndex = -1;
    
    for (const marketWord of marketWords) {
      const foundIndex = lineWords.slice(lastIndex + 1).findIndex(w => w === marketWord);
      if (foundIndex === -1) {
        allWordsFound = false;
        break;
      }
      lastIndex += foundIndex + 1;
    }

    if (allWordsFound) {
      // Look in next 6 lines for result
      for (let j = i; j < i + 6 && j < lines.length; j++) {
        const result = parseTwoDigitResult(lines[j]);
        if (result) {
          return result;
        }
      }
    }
  }

  return {};
}

export async function scrapeResult(
  url: string,
  marketName?: string,
  opts?: { forceProxy?: boolean }
): Promise<ScrapedResult> {

  if (marketName) {
    if (url.includes("satta-king-fast.com")) {
      return await scrapeSattaKingFast(marketName, opts);
    }
    if (url.includes("satkamatka.com.in")) {
      return await scrapeSattaMatkaComIn(marketName, opts);
    }
  }


  const response = await fetchUrl(url, opts);

  const $ = cheerio.load(response.data);
  const text = $("body").text();

  const match = text.match(/(\d{1,3})-(\d{1,3})-(\d{1,3})/);

  if (match) {
    return {
      openResult: match[1],
      jodiResult: match[2],
      closeResult: match[3],
    };
  }

  return {};
}

// ================= SATT A KING FAST SCRAPER =================
async function scrapeSattaKingFast(
  marketName: string,
  opts?: { forceProxy?: boolean }
): Promise<ScrapedResult> {
  try {
    const response = await fetchUrl(SATTA_KING_FAST_URL, opts);

    const $ = cheerio.load(response.data);
    const directResult = findSattaKingFastMarketResult($, marketName);
    if (directResult.closeResult) {
      return directResult;
    }

    const text = $("body").text();
    const lines = text
      .split("\n")
      .map(line => line.trim())
      .filter(line => line.length > 0);
    
    const result = findMarketResult(lines, marketName);
    return result;
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    errorM1(`scrapeSattaKingFast error: ${errorMsg}`);
    return {};
  }
}

// ================= SATKAMATKA (FIRST PAGE ONLY) =================
export async function scrapeSattaMatkaComIn(
  marketName: string,
  opts?: { forceProxy?: boolean }
): Promise<ScrapedResult> {
  try {
    logM1(`🔍 Scraping satkamatka.com.in for: "${marketName}"`);
    const response = await fetchUrl("https://satkamatka.com.in/", opts);
    const $ = cheerio.load(response.data);
    const cleanMarket = normalizeMarketNameForMatch(marketName);
    logM1(`   Normalized search name: "${cleanMarket}"`);

    logM1(`📄 Searching HTML for .game_list elements...`);
    const gameRows = $(".game_list")
      .toArray()
      .map(el => {
        const name = $(el).find(".game_name").text().trim();
        const rawNumber = $(el).find(".game_number").text().trim();
        return {
          name,
          rawNumber,
          cleanName: normalizeMarketNameForMatch(name),
        };
      })
      .filter(row => row.name && row.rawNumber && !/^loading\.\.\./i.test(row.rawNumber));

    logM1(`✅ Found ${gameRows.length} game rows on satkamatka.com.in`);
    if (gameRows.length > 0) {
      logM1(`📋 Available markets: ${gameRows.map(r => r.name).slice(0, 5).join(", ")}...`);
    } else {
      logM1(`⚠️ No .game_list elements found - selector may have changed on website`);
    }

    if (gameRows.length > 0) {
      for (const row of gameRows) {
        if (isSattaMatkaMarketMatch(row.cleanName, cleanMarket)) {
          logM1(`🎯 EXACT MATCH: DB="${cleanMarket}" ↔ Website="${row.cleanName}" (Display: "${row.name}")`);
          const parsed = parseSattaMatkaComInNumber(row.rawNumber);
          if (parsed) {
            logM1(`✅ RESULT PARSED: ${row.rawNumber}`);
            return parsed;
          }
        }
      }

      logM1(`❌ No exact match found for "${cleanMarket}" in gameRows`);
    }

    logM1(`⚠️ No exact match found in gameRows, trying fallback text parsing...`);
    const text = $("body").text();
    const lines = text.split("\n").map(l => l.trim()).filter(l => l.length > 0);
    const cleanMarketLine = normalizeMarketNameForMatch(marketName);

    logM1(`📝 Parsing ${lines.length} lines of text with EXACT matching only...`);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const cleanLine = normalizeMarketNameForMatch(line);
      if (isSattaMatkaMarketMatch(cleanLine, cleanMarketLine)) {
        logM1(`🎯 FALLBACK EXACT MATCH at line ${i}: "${line}"`);
        for (let j = i; j < i + 5 && j < lines.length; j++) {
          const parsed = parseSattaMatkaComInNumber(lines[j]);
          if (parsed) {
            logM1(`✅ FALLBACK RESULT: ${lines[j]}`);
            return parsed;
          }
        }
      }
    }

    logM1(`❌ No exact match found in fallback parsing`);
    return {};
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    errorM1(`Error fetching ${marketName}: ${errorMsg}`);
    return {};
  }
}

// ================= AKINGSATTA.IN (MARKETS2 FALLBACK) =================
export async function scrapeAkingSattaComIn(
  marketName: string,
  opts?: { forceProxy?: boolean }
): Promise<ScrapedResult> {
  try {
    logM2(`Fetching fallback results from akingsatta.in for ${marketName}`);

    const urls = [
      "https://akingsatta.in/",
      "https://www.akingsatta.in/",
      "https://akingsatta.com/",
    ];

    let response: any = null;
    let lastError: any = null;

    for (const url of urls) {
      try {
        logM2(`Trying ${url}`);
        response = await fetchUrl(url, { ...opts, forceProxy: true, retryCount: 2 });
        if (response && response.data && response.data.length > 500) {
          logM2(`Fetched page content from ${url}`);
          break;
        }
      } catch (err) {
        lastError = err;
        warnM2(`Failed to fetch ${url}: ${err instanceof Error ? err.message : err}`);
      }
    }

    if (!response || !response.data) {
      errorM2(`Could not fetch akingsatta.in. Last error: ${lastError}`);
      return {};
    }

    const $ = cheerio.load(response.data);
    const lines = $("body").text().split("\n").map(l => l.trim()).filter(l => l.length > 0);
    const cleanMarket = normalizeScrapeLine(marketName);

    let foundResult: ScrapedResult | undefined;

    for (let i = 0; i < lines.length && !foundResult; i++) {
      const line = lines[i];
      const cleanLine = normalizeScrapeLine(line);
      if (cleanLine !== cleanMarket) continue;

      for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
        const parsed = parseSattaMatkaComInNumber(lines[j]);
        if (parsed) {
          foundResult = parsed;
          break;
        }
      }
    }

    if (foundResult) {
      logM2(`Found fallback result for ${marketName}`);
      return foundResult;
    }

    const marketWords = cleanMarket.split(/\s+/).filter(Boolean);
    if (marketWords.length > 0) {
      for (let i = 0; i < lines.length && !foundResult; i++) {
        const cleanLine = normalizeScrapeLine(lines[i]);
        const lineWords = cleanLine.split(/\s+/);
        const allWordsFound = marketWords.every(word => lineWords.includes(word));
        if (!allWordsFound) continue;

        for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
          const parsed = parseSattaMatkaComInNumber(lines[j]);
          if (parsed) {
            foundResult = parsed;
            break;
          }
        }
      }
    }

    if (foundResult) {
      logM2(`Found fuzzy fallback result for ${marketName}`);
      return foundResult;
    }

    warnM2(`No fallback result found for ${marketName}`);
    return {};
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    errorM2(`Error fetching from akingsatta.in for ${marketName}: ${errorMsg}`);
    return {};
  }
}

// ================= MARKETS2 LIVE RESULTS (AKINGSATTA WITH PROPER HTML PARSING) =================
export async function scrapeLiveResults(marketName: string, opts?: { forceProxy?: boolean }): Promise<ScrapedResultWithYesterday> {
  try {
    logM2(`Fetching live Markets2 results for ${marketName}`);

    const response = await fetchUrl("https://akingsatta.in/", { ...opts, forceProxy: true, retryCount: 2 });
    if (!response || !response.data) {
      errorM2(`Could not fetch live results for ${marketName}`);
      return {};
    }

    const $ = cheerio.load(response.data);
    const cleanMarket = normalizeScrapeLine(marketName);
    const rows = $("tr.game-result").toArray();
    logM2(`Found ${rows.length} market rows on akingsatta.in`);

    for (const row of rows) {
      const $row = $(row);
      const marketText = $row.find("h3.game-name").first().text().trim();
      if (!marketText) continue;

      const cleanRowMarket = normalizeScrapeLine(marketText);
      if (cleanRowMarket !== cleanMarket) continue;

      logM2(`Found market row for ${marketText}`);
      const todayNumber = $row.find("td.today-number h3").first().text().trim();
      const yesterdayNumber = $row.find("td.yesterday-number h3").first().text().trim();

      const result: ScrapedResultWithYesterday = {};

      if (todayNumber && todayNumber !== "XX") {
        const todayMatch = String(todayNumber).match(/(\d{2})/);
        if (todayMatch) {
          result.openResult = todayMatch[1].charAt(0);
          result.jodiResult = todayMatch[1];
          result.closeResult = todayMatch[1].charAt(1);
          logM2(`Today's result for ${marketName}: ${result.jodiResult}`);
        }
      } else {
        result.openResult = "XX";
        result.jodiResult = "XX";
        result.closeResult = "XX";
      }

      if (yesterdayNumber && yesterdayNumber !== "XX") {
        const yesterdayMatch = String(yesterdayNumber).match(/(\d{2})/);
        if (yesterdayMatch) {
          result.yesterdayOpenResult = yesterdayMatch[1].charAt(0);
          result.yesterdayJodiResult = yesterdayMatch[1];
          result.yesterdayCloseResult = yesterdayMatch[1].charAt(1);
          logM2(`Yesterday's result for ${marketName}: ${result.yesterdayJodiResult}`);
        }
      } else {
        result.yesterdayOpenResult = "XX";
        result.yesterdayJodiResult = "XX";
        result.yesterdayCloseResult = "XX";
      }

      return result;
    }

    warnM2(`Market ${marketName} not found in HTML rows, falling back to line parsing`);
    return await scrapeAkingSattaComIn(marketName, opts);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    errorM2(`Error fetching live results for ${marketName}: ${errorMsg}`);
    return {};
  }
}

// ================= MAIN FUNCTION =================
function normalizeResultField(value: unknown, options?: { fallback?: string; maxLength?: number }): string {
  const fallback = options?.fallback ?? "XX";
  const maxLength = options?.maxLength ?? 3;
  const raw = String(value ?? "").trim();

  if (!raw || /^x+$/i.test(raw) || /^xx+$/i.test(raw)) {
    return fallback;
  }

  const digitsOnly = raw.replace(/\D+/g, "");
  if (!digitsOnly) {
    return fallback;
  }

  const normalized = digitsOnly.slice(0, maxLength);
  if (normalized.length === 1 && maxLength > 1) {
    return normalized.padStart(2, "0");
  }

  return normalized || fallback;
}

async function recordMarketFetchFailure(
  market: typeof marketsTable.$inferSelect,
  sourceUrl: string,
  errorMessage: string,
  isPendingFinalResult = false,
): Promise<void> {
  if (isPendingFinalResult) {
    warnM1(`${market.name}: ${errorMessage}`);
  } else {
    errorM1(`${market.name}: ${errorMessage}`);
  }

  try {
    await db.update(marketsTable)
      .set({ fetchError: errorMessage })
      .where(eq(marketsTable.id, market.id));
  } catch (error) {
    console.error(`[M1] Could not update fetchError for ${market.name}:`, error);
  }

  try {
    await db.insert(scraperLogsTable).values({
      marketId: market.id,
      marketName: market.name,
      sourceUrl,
      success: false,
      errorMessage,
    });
  } catch (error) {
    console.error(`[M1] Could not persist scraper failure log for ${market.name}:`, error);
  }
}

export async function fetchAndUpdateMarketResult(
  marketId: number
) {
  const [market] = await db
    .select()
    .from(marketsTable)
    .where(eq(marketsTable.id, marketId));

  if (!market) {
    logM1(`Market ID ${marketId} not found in database`);
    return { success: false, message: "Market not found" };
  }


  const marketIsClosed = isMarketClosedForResult(market.openTime, market.closeTime);
  let scraped: DpBossScrapedResult = {};
  let sourceUrl = process.env.DPBOSS_RESULTS_URL?.trim() || "not-configured";

  try {
    sourceUrl = getDpBossResultsUrl();
    // Market 1 uses DPBoss as its single result source.
    scraped = await scrapeDpBossTax(market.name, {
      allowFinalResult: marketIsClosed,
    });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await recordMarketFetchFailure(market, sourceUrl, errorMessage);
    return { success: false, message: errorMessage };
  }

  const resultDateStr = getTodayDateIST();

  const [existingResult] = await db
    .select()
    .from(resultsTable)
    .where(
      and(
        eq(resultsTable.marketId, marketId),
        eq(resultsTable.resultDate, resultDateStr)
      )
    );

  const hasAnyScrapedResult = Boolean(scraped.openResult || scraped.closeResult || scraped.jodiResult);
  const shouldSaveLiveLoadingPlaceholder =
    !marketIsClosed && scraped.source === "live" && scraped.state === "loading";

  if (scraped.failureReason) {
    await recordMarketFetchFailure(market, sourceUrl, scraped.failureReason);
    return {
      success: false,
      message: scraped.failureReason,
      data: {
        openResult: existingResult?.openResult ?? "XX",
        jodiResult: existingResult?.jodiResult ?? "XX",
        closeResult: existingResult?.closeResult ?? "XX",
      },
    };
  }

  // Keep a previously scraped result until the source has data for this market.
  if (!hasAnyScrapedResult && !shouldSaveLiveLoadingPlaceholder) {
    const errorMessage = `No result available for ${market.name}; preserving existing result and skipping write`;
    await recordMarketFetchFailure(market, sourceUrl, errorMessage);
    return {
      success: false,
      message: errorMessage,
      data: {
        openResult: existingResult?.openResult ?? "XX",
        jodiResult: existingResult?.jodiResult ?? "XX",
        closeResult: existingResult?.closeResult ?? "XX",
      },
    };
  }

  const parsedOpen = shouldSaveLiveLoadingPlaceholder
    ? "XX"
    : normalizeResultField(scraped.openResult, { fallback: "XX", maxLength: 3 });
  const parsedJodi = shouldSaveLiveLoadingPlaceholder
    ? "XX"
    : normalizeResultField(scraped.jodiResult, { fallback: "XX", maxLength: 2 });
  const parsedClose = shouldSaveLiveLoadingPlaceholder
    ? "XX"
    : normalizeResultField(scraped.closeResult, { fallback: "XX", maxLength: 3 });

  const cleanedOpen = scraped.openResult ? parsedOpen : existingResult?.openResult ?? parsedOpen;
  const cleanedJodi = scraped.jodiResult ? parsedJodi : existingResult?.jodiResult ?? parsedJodi;
  const cleanedClose = scraped.closeResult ? parsedClose : existingResult?.closeResult ?? parsedClose;
  const hasCompleteFetchedResult = hasCompleteMarketResult({
    openResult: parsedOpen,
    jodiResult: parsedJodi,
    closeResult: parsedClose,
  });

  if (marketIsClosed && scraped.source === "final" && !hasCompleteFetchedResult) {
    const errorMessage = `DPBoss final result pending: ${market.name} is incomplete; preserving the saved result and retrying`;
    await recordMarketFetchFailure(market, sourceUrl, errorMessage, true);
    return { success: false, message: errorMessage };
  }

  const pendingFinalMessage = scraped.finalResultPending
    ? `DPBoss final result pending: ${market.name} is incomplete; preserving the saved result and retrying`
    : null;
  if (pendingFinalMessage) {
    await recordMarketFetchFailure(market, sourceUrl, pendingFinalMessage, true);
  }

  const finalMismatchMessage = marketIsClosed && scraped.source === "final"
    ? getFinalResultMismatchMessage(existingResult, {
      openResult: cleanedOpen,
      jodiResult: cleanedJodi,
      closeResult: cleanedClose,
    })
    : undefined;
  if (finalMismatchMessage) {
    console.warn(`[M1] ${market.name}: ${finalMismatchMessage}`);
  }

  const isFinal = shouldMarkMarketResultFinal(marketIsClosed, {
    openResult: parsedOpen,
    jodiResult: parsedJodi,
    closeResult: parsedClose,
  });
  const incompleteMessage = shouldSaveLiveLoadingPlaceholder
    ? "DPBoss live result is still loading; retrying on the next scheduler run"
    : "DPBoss result is incomplete; retrying on the next scheduler run";

  logM1(`✅ SCRAPED RESULT: ${cleanedOpen}-${cleanedJodi}-${cleanedClose}`);

  try {
    if (existingResult) {
      await db.update(resultsTable).set({
        openResult: cleanedOpen,
        closeResult: cleanedClose,
        jodiResult: cleanedJodi,
        isFinal,
      }).where(and(
        eq(resultsTable.marketId, market.id),
        eq(resultsTable.resultDate, resultDateStr),
      ));
    } else {
      await db.insert(resultsTable).values({
        marketId: market.id,
        resultDate: resultDateStr,
        openResult: cleanedOpen,
        closeResult: cleanedClose,
        jodiResult: cleanedJodi,
        isFinal,
      });
    }

    await db.update(marketsTable).set({
      lastFetchedAt: new Date(),
      fetchError: pendingFinalMessage ?? (!hasCompleteFetchedResult ? incompleteMessage : null),
      openResult: cleanedOpen,
      closeResult: cleanedClose,
      jodiResult: cleanedJodi,
    }).where(eq(marketsTable.id, marketId));

    await db.insert(scraperLogsTable).values({
      marketId: market.id,
      marketName: market.name,
      sourceUrl,
      success: hasCompleteFetchedResult,
      openResult: cleanedOpen,
      closeResult: cleanedClose,
      jodiResult: cleanedJodi,
      errorMessage: finalMismatchMessage ?? (!hasCompleteFetchedResult ? incompleteMessage : null),
    });
  } catch (error) {
    const errorMessage = `Failed to save fetched result: ${error instanceof Error ? error.message : String(error)}`;
    await recordMarketFetchFailure(market, sourceUrl, errorMessage);
    return { success: false, message: errorMessage };
  }

  if (!hasCompleteFetchedResult) {
    logM1(`${market.name}: ${incompleteMessage}`);
    return {
      success: false,
      message: `${market.name}: ${incompleteMessage}`,
      data: { openResult: cleanedOpen, jodiResult: cleanedJodi, closeResult: cleanedClose },
    };
  }

  if (finalMismatchMessage) {
    return {
      success: true,
      message: `${market.name}: ${finalMismatchMessage}`,
      data: { openResult: cleanedOpen, jodiResult: cleanedJodi, closeResult: cleanedClose },
    };
  }

  logM1(`✨ SUCCESS - ${market.name}`);
  return {
    success: true,
    message: `✅ M1 → ${market.name}: ${cleanedOpen}-${cleanedJodi}-${cleanedClose}`,
    data: { openResult: cleanedOpen, jodiResult: cleanedJodi, closeResult: cleanedClose },
  };
}