/**
 * 끝난 라이브의 "채팅 다시보기"를 처음부터 끝까지 모두 받아 chat_messages 에 넣는다.
 *
 *   npm run replay -- <영상ID 또는 URL>            # 받기만 하고 개수·시간 범위를 보여 줌 (DB 안 바꿈)
 *   npm run replay -- <영상ID 또는 URL> --save     # chat_messages 에 넣음 (이미 있는 댓글은 건너뜀)
 *
 * YouTube Data API 는 방송이 끝나면 채팅을 돌려주지 않으므로, 유튜브 웹 플레이어가 다시보기 채팅을
 * 불러오는 공개 경로(youtubei live_chat/get_live_chat_replay)를 쓴다. "인기 채팅"이 아닌 "전체 채팅"을 받는다.
 * 메시지 ID 는 Data API 형식("LCC." + base64)으로 바꿔 저장하므로, 방송 중 수집한 댓글과 중복되지 않는다.
 */
import { writeFileSync } from "node:fs";
import { adminClient } from "../src/lib/supabase";
import { parseVideoId } from "../src/lib/youtube";

const input = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!input) {
  console.error("사용법: npm run replay -- <영상ID 또는 URL> [--save] [--out 파일.json]");
  process.exit(2);
}
const videoId = parseVideoId(input);
const save = process.argv.includes("--save");
const outIdx = process.argv.indexOf("--out");
const outFile = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* eslint-disable @typescript-eslint/no-explicit-any */
function findAll(obj: any, key: string, out: any[] = []): any[] {
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === key) out.push(v);
      findAll(v, key, out);
    }
  }
  return out;
}

/**
 * 다시보기 채팅 ID → Data API 메시지 ID.
 * 둘 다 같은 protobuf 묶음(0x0a len 내부ID)을 감싼 base64 인데, 바깥 필드 번호만 다르다.
 * 다시보기 = base64(0x0a len 묶음), Data API = "LCC." + base64(0x12 len 묶음).
 */
export function toDataApiId(id: string): string {
  const b = Buffer.from(id, "base64");
  if (b[0] !== 0x0a || b[1] !== b.length - 2) return `REPLAY.${id}`; // 모르는 형식이면 겹치지 않게 따로 표시
  return "LCC." + Buffer.concat([Buffer.from([0x12]), b.subarray(1)]).toString("base64");
}

function runsText(runs: any[] | undefined): string {
  return (runs ?? [])
    .map((r) => r.text ?? (r.emoji ? (r.emoji.isCustomEmoji ? `:${r.emoji.shortcuts?.[0]?.replace(/:/g, "") ?? "emoji"}:` : r.emoji.emojiId) : ""))
    .join("")
    .trim();
}

function role(badges: any[] | undefined): "owner" | "moderator" | "viewer" {
  const icons = (badges ?? []).map((b) => b.liveChatAuthorBadgeRenderer?.icon?.iconType);
  if (icons.includes("OWNER")) return "owner";
  if (icons.includes("MODERATOR")) return "moderator";
  return "viewer";
}

async function main() {
  // 1) 영상 페이지에서 API 키·클라이언트 버전·방문자 정보·쿠키와 첫 채팅 continuation 을 얻는다
  const page = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=ko`, { headers: { "User-Agent": UA, "Accept-Language": "ko-KR,ko;q=0.9" } });
  const cookies = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const html = await page.text();
  const apiKey = /"INNERTUBE_API_KEY":"([^"]+)"/.exec(html)?.[1];
  const clientVersion = /"INNERTUBE_CLIENT_VERSION":"([^"]+)"/.exec(html)?.[1];
  const visitorData = /"VISITOR_DATA":"([^"]+)"/.exec(html)?.[1];
  const firstCont = /"reloadContinuationData":\{"continuation":"([^"]+)"/.exec(html)?.[1];
  if (!apiKey || !clientVersion) throw new Error("유튜브 페이지에서 채팅 정보를 찾지 못했습니다.");
  if (!firstCont) throw new Error("이 영상에는 채팅 다시보기가 없습니다.");

  const post = async (continuation: string, offsetMs: number): Promise<any> => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`https://www.youtube.com/youtubei/v1/live_chat/get_live_chat_replay?key=${apiKey}&prettyPrint=false`, {
        method: "POST",
        headers: {
          "User-Agent": UA,
          "Content-Type": "application/json",
          Cookie: cookies,
          Origin: "https://www.youtube.com",
          "X-Youtube-Client-Name": "1",
          "X-Youtube-Client-Version": clientVersion,
        },
        body: JSON.stringify({
          context: { client: { clientName: "WEB", clientVersion, hl: "ko", gl: "KR", visitorData } },
          continuation,
          currentPlayerState: { playerOffsetMs: String(offsetMs) },
        }),
      });
      if (res.ok) return res.json();
      if (attempt >= 5) throw new Error(`다시보기 채팅 요청 실패: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      await sleep(2000 * attempt);
    }
  };

  // 2) 기본은 "주요 채팅"(일부 걸러진 채팅)이므로, 응답 머리의 메뉴에서 "실시간 채팅 다시보기"(전체)로 바꾼다
  const probe = await post(firstCont, 0);
  const menu = (findAll(probe, "subMenuItems")[0] ?? []) as any[];
  const allChat = menu.find((m) => /실시간 채팅|Live chat replay/i.test(m.title ?? "")) ?? menu[1];
  let continuation: string | undefined = findAll(allChat, "reloadContinuationData")[0]?.continuation;
  if (!continuation) {
    console.log("전체 채팅 메뉴를 찾지 못해 기본(주요 채팅)으로 받습니다.");
    continuation = firstCont;
  }
  console.log(`채팅 다시보기: ${allChat?.title ?? "(기본)"} / 클라이언트 ${clientVersion}`);

  const rows = new Map<string, { id: string; channel_id: string; display_name: string; message: string; published_at: string; author_role: string; video_id: string; offset_ms: number }>();
  let calls = 0;
  let lastOffset = 0;
  while (continuation) {
    const json = await post(continuation, lastOffset);
    calls++;
    const lcc = json?.continuationContents?.liveChatContinuation;
    for (const a of lcc?.actions ?? []) {
      const offset = Number(a.replayChatItemAction?.videoOffsetTimeMsec ?? 0);
      if (offset > lastOffset) lastOffset = offset;
      for (const inner of a.replayChatItemAction?.actions ?? []) {
        const item = inner.addChatItemAction?.item;
        const r = item?.liveChatTextMessageRenderer ?? item?.liveChatPaidMessageRenderer;
        if (!r?.id || !r.authorExternalChannelId) continue;
        const message = runsText(r.message?.runs);
        if (!message) continue;
        const id = toDataApiId(r.id);
        rows.set(id, {
          id,
          channel_id: r.authorExternalChannelId,
          display_name: r.authorName?.simpleText ?? "",
          message,
          published_at: new Date(Number(r.timestampUsec) / 1000).toISOString(),
          author_role: role(r.authorBadges),
          video_id: videoId,
          offset_ms: offset,
        });
      }
    }
    const next = lcc?.continuations?.[0];
    continuation = next?.liveChatReplayContinuationData?.continuation ?? next?.playerSeekContinuationData?.continuation;
    if (!next?.liveChatReplayContinuationData) continuation = undefined; // seek 은 끝을 뜻함
    if (calls % 20 === 0) console.log(`  ${calls}번 요청 · ${rows.size}건 · 영상 ${Math.round(lastOffset / 60000)}분 지점`);
    await sleep(300);
  }

  const list = [...rows.values()].sort((a, b) => a.published_at.localeCompare(b.published_at));
  const people = new Set(list.map((r) => r.channel_id));
  const fmt = (s?: string) => (s ? new Date(s).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false }) : "-");
  console.log(`\n받은 댓글 ${list.length}건 · ${people.size}명 · 요청 ${calls}번`);
  console.log(`시간 범위: ${fmt(list[0]?.published_at)} → ${fmt(list.at(-1)?.published_at)} (영상 ${Math.round(lastOffset / 60000)}분까지)`);
  if (outFile) writeFileSync(outFile, JSON.stringify(list, null, 1));

  if (!save) {
    console.log("\nDB 는 바꾸지 않았어요. 넣으려면 --save");
    return;
  }
  const db = adminClient();
  const { data: existing, error } = await db.from("chat_messages").select("id").eq("video_id", videoId).range(0, 99999);
  if (error) throw error;
  const have = new Set((existing ?? []).map((r) => r.id));
  const fresh = list.filter((r) => !have.has(r.id)).map((r) => ({ id: r.id, channel_id: r.channel_id, display_name: r.display_name, message: r.message, published_at: r.published_at, author_role: r.author_role, video_id: r.video_id }));
  for (let i = 0; i < fresh.length; i += 500) {
    const { error: e } = await db.from("chat_messages").upsert(fresh.slice(i, i + 500), { onConflict: "id", ignoreDuplicates: true });
    if (e) throw e;
  }
  const overlap = list.length - fresh.length;
  console.log(`\nDB 반영: 새로 ${fresh.length}건 추가 · 방송 중 이미 받은 ${overlap}건은 건너뜀 (방송 중 수집분 ${have.size}건 중 다시보기와 겹친 것 ${overlap}건)`);
}

main().catch((e) => {
  console.error("실패:", e instanceof Error ? e.message : e);
  process.exit(1);
});
