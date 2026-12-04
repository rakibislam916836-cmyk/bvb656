require('dotenv').config();
const express = require('express');
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');

// ==========================================
// 1. ENVIRONMENT & INITIAL CONFIG
// ==========================================
const PORT = process.env.PORT || 3001;
const BOT_TOKEN = process.env.BOT_TOKEN;
const TARGET_CHANNEL = (process.env.TARGET_CHANNEL || '').trim();
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '').trim();
const INITIAL_BASE_URL = (
  process.env.WEBSITE_BASE_URL || 'https://curious-semifreddo-9df81a.netlify.app/?v='
).trim();
const DATABASE_URL = (
  process.env.DATABASE_URL || 'https://free-fire-tournament-94280-default-rtdb.firebaseio.com'
).replace(/\/+$/, '');
const POLL_VIDEOS_SECONDS = Math.max(5, Number(process.env.POLL_VIDEOS_SECONDS) || 20);
const DEFAULT_THUMBNAIL =
  process.env.DEFAULT_THUMBNAIL || 'https://via.placeholder.com/1280x720?text=JavaGoat+Video';

if (!BOT_TOKEN || !TARGET_CHANNEL) {
  console.error('❌ ERROR: BOT_TOKEN এবং TARGET_CHANNEL অবশ্যই সেট করতে হবে।');
  process.exit(1);
}

// ==========================================
// 2. FIREBASE REST CLIENT
// ==========================================
const dbApi = axios.create({
  baseURL: DATABASE_URL,
  timeout: 20000
});

async function restGet(nodePath) {
  const clean = String(nodePath || '').replace(/^\/+/, '');
  const res = await dbApi.get(`/${clean}.json`);
  return res.data;
}

async function restSet(nodePath, data) {
  const clean = String(nodePath || '').replace(/^\/+/, '');
  const res = await dbApi.put(`/${clean}.json`, data);
  return res.data;
}

// ==========================================
// 3. EXPRESS HEALTH SERVER
// ==========================================
const app = express();
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'running',
    mode: 'REST_API',
    targetChannel: TARGET_CHANNEL,
    websiteBaseUrl: state.websiteBaseUrl,
    intervalMinutes: state.intervalMinutes,
    paused: state.paused,
    queueCount: state.queue.length,
    buttonCount: state.buttons.length,
    nextPostAt: state.nextPostAt ? new Date(state.nextPostAt).toISOString() : null
  });
});
app.get('/health', (req, res) => res.status(200).send('OK'));
app.listen(PORT, () => console.log(`🌐 Health server running on port ${PORT}`));

// ==========================================
// 4. COLOR PALETTE & RUNTIME STATE
// ==========================================
const COLOR_KEYS = ['red', 'blue', 'green', 'gold', 'purple', 'orange', 'dark', 'white', 'none'];

const COLOR_MAP = {
  red: '🔴',
  blue: '🔵',
  green: '🟢',
  gold: '🟡',
  purple: '🟣',
  orange: '🟠',
  dark: '⚫',
  white: '⚪',
  none: ''
};

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const state = {
  websiteBaseUrl: INITIAL_BASE_URL,
  intervalMinutes: Number(process.env.POST_INTERVAL_MINUTES) || 30,
  paused: false,
  captionMode: 'short', // 'title' | 'short' | 'full'
  postOrder: 'oldest', // 'oldest' | 'newest' | 'random'
  useDefaultThumbOnly: false,
  footerText: '',
  nextPostAt: null,
  queue: [],
  postedIds: new Set(),
  skippedIds: new Set(),
  buttons: [
    { text: 'ভিডিও দেখুন', color: 'red', urlTemplate: '{postUrl}' },
    { text: 'ওয়েবসাইট ভিজিট করুন', color: 'blue', urlTemplate: '{domain}' }
  ]
};

const userInputState = new Map();

function isAdminUser(id) {
  if (!ADMIN_CHAT_ID) return true;
  return String(id) === ADMIN_CHAT_ID;
}

function escapeMarkdown(text = '') {
  return String(text).replace(/([_*`\[])/g, '\\$1');
}

function buildPostUrl(videoId) {
  const base = state.websiteBaseUrl;
  if (base.endsWith('=') || base.endsWith('/') || base.endsWith('?')) {
    return `${base}${encodeURIComponent(videoId)}`;
  }
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}v=${encodeURIComponent(videoId)}`;
}

function getDomainFromBaseUrl() {
  try {
    return new URL(state.websiteBaseUrl).origin;
  } catch {
    return state.websiteBaseUrl;
  }
}

function formatButtonLabel(btn) {
  const emoji = COLOR_MAP[(btn.color || '').toLowerCase()] || '';
  const cleanText = (btn.text || 'Button').trim();
  if (!emoji) return cleanText;
  if (cleanText.startsWith(emoji)) return cleanText;
  return `${emoji} ${cleanText}`;
}

function buildInlineKeyboard(video) {
  const postUrl = buildPostUrl(video.id);
  const domain = getDomainFromBaseUrl();
  const directVideoUrl = video.videoUrl || video.downloadLink || postUrl;

  const inlineKeyboard = state.buttons.map((btn) => {
    const resolvedUrl = (btn.urlTemplate || '{postUrl}')
      .replace(/\{postUrl\}/g, postUrl)
      .replace(/\{domain\}/g, domain)
      .replace(/\{videoUrl\}/g, directVideoUrl)
      .replace(/\{id\}/g, encodeURIComponent(video.id));

    return [
      {
        text: formatButtonLabel(btn),
        url: resolvedUrl
      }
    ];
  });

  return { inline_keyboard: inlineKeyboard };
}

function normalizeVideo(id, data) {
  return {
    id,
    title: data.title || 'Untitled Video',
    description: data.description || '',
    category: data.category || '',
    thumbnail: data.thumbnail || DEFAULT_THUMBNAIL,
    videoUrl: data.videoUrl || '',
    downloadLink: data.downloadLink || '',
    timestamp: data.timestamp || 0
  };
}

function sortQueueByOrder() {
  if (state.postOrder === 'newest') {
    state.queue.sort((a, b) => b.timestamp - a.timestamp);
  } else if (state.postOrder === 'oldest') {
    state.queue.sort((a, b) => a.timestamp - b.timestamp);
  }
}

async function markVideoAsCut(video) {
  if (!video || !video.id) return;
  state.skippedIds.add(video.id);
  try {
    await restSet(`channelAutoposterSkipped/${video.id}`, {
      cutAt: Date.now(),
      title: video.title || ''
    });
  } catch (err) {
    console.warn('⚠️ Failed to persist skipped video:', err.message);
  }
}

// ==========================================
// 5. FIREBASE CONFIG, POSTED & SKIPPED (REST)
// ==========================================
async function saveConfig() {
  await restSet('channelAutoposterConfig', {
    websiteBaseUrl: state.websiteBaseUrl,
    intervalMinutes: state.intervalMinutes,
    paused: state.paused,
    captionMode: state.captionMode,
    postOrder: state.postOrder,
    useDefaultThumbOnly: state.useDefaultThumbOnly,
    footerText: state.footerText,
    buttons: state.buttons
  });
}

async function initFromFirebase() {
  try {
    const cfg = await restGet('channelAutoposterConfig');
    if (cfg && typeof cfg === 'object') {
      if (cfg.websiteBaseUrl) state.websiteBaseUrl = cfg.websiteBaseUrl;
      if (typeof cfg.intervalMinutes === 'number' && cfg.intervalMinutes > 0) {
        state.intervalMinutes = cfg.intervalMinutes;
      }
      if (typeof cfg.paused === 'boolean') state.paused = cfg.paused;
      if (['title', 'short', 'full'].includes(cfg.captionMode)) state.captionMode = cfg.captionMode;
      if (['oldest', 'newest', 'random'].includes(cfg.postOrder)) state.postOrder = cfg.postOrder;
      if (typeof cfg.useDefaultThumbOnly === 'boolean') {
        state.useDefaultThumbOnly = cfg.useDefaultThumbOnly;
      }
      if (typeof cfg.footerText === 'string') state.footerText = cfg.footerText;
      if (Array.isArray(cfg.buttons) && cfg.buttons.length > 0) {
        state.buttons = cfg.buttons;
      }
    } else {
      await saveConfig();
    }

    const posted = await restGet('channelAutoposterPosted');
    if (posted && typeof posted === 'object') {
      Object.keys(posted).forEach((id) => state.postedIds.add(id));
    }

    const skipped = await restGet('channelAutoposterSkipped');
    if (skipped && typeof skipped === 'object') {
      Object.keys(skipped).forEach((id) => state.skippedIds.add(id));
    }
  } catch (err) {
    console.warn('⚠️ Initial REST load warning:', err.message);
  }
}

// ==========================================
// 6. POLL NEW VIDEOS FROM 'videos/' (REST)
// ==========================================
let isSyncingVideos = false;

async function syncVideosFromFirebase() {
  if (isSyncingVideos) return;
  isSyncingVideos = true;
  try {
    const videosObj = await restGet('videos');
    if (!videosObj || typeof videosObj !== 'object') return;

    let addedCount = 0;
    for (const [videoId, rawData] of Object.entries(videosObj)) {
      if (!videoId || !rawData || typeof rawData !== 'object') continue;
      if (state.postedIds.has(videoId)) continue;
      if (state.skippedIds.has(videoId)) continue;
      if (state.queue.some((item) => item.id === videoId)) continue;

      state.queue.push(normalizeVideo(videoId, rawData));
      addedCount++;
    }

    if (addedCount > 0) {
      sortQueueByOrder();
      console.log(`📥 Synced ${addedCount} new video(s) | Queue size: ${state.queue.length}`);
    }
  } catch (err) {
    console.warn('⚠️ Video sync warning:', err.message);
  } finally {
    isSyncingVideos = false;
  }
}

function startVideoPoller() {
  syncVideosFromFirebase();
  setInterval(syncVideosFromFirebase, POLL_VIDEOS_SECONDS * 1000);
}

// ==========================================
// 7. POST VIDEO TO TARGET CHANNEL (REST)
// ==========================================
function buildCaption(video) {
  const lines = [`🎬 *${escapeMarkdown(video.title)}*`];
  if (video.category) {
    lines.push(`📂 ক্যাটাগরি: ${escapeMarkdown(video.category)}`);
  }
  if (state.captionMode === 'short' && video.description) {
    lines.push(`\n${escapeMarkdown(video.description.slice(0, 180))}`);
  } else if (state.captionMode === 'full' && video.description) {
    lines.push(`\n${escapeMarkdown(video.description.slice(0, 700))}`);
  }
  if (state.footerText.trim()) {
    lines.push(`\n${escapeMarkdown(state.footerText.trim())}`);
  }
  return lines.join('\n').slice(0, 1024);
}

function pickNextVideo() {
  if (state.queue.length === 0) return null;
  if (state.postOrder === 'random') {
    const idx = Math.floor(Math.random() * state.queue.length);
    return state.queue.splice(idx, 1)[0];
  }
  sortQueueByOrder();
  return state.queue.shift();
}

async function postNextVideoFromQueue(force = false) {
  if (!force && state.paused) return { ok: false, reason: 'paused' };
  if (state.queue.length === 0) return { ok: false, reason: 'empty' };

  const video = pickNextVideo();
  if (!video || state.postedIds.has(video.id) || state.skippedIds.has(video.id)) {
    return { ok: false, reason: 'duplicate_or_cut' };
  }

  const caption = buildCaption(video);
  const replyMarkup = buildInlineKeyboard(video);
  const thumbUrl = state.useDefaultThumbOnly
    ? DEFAULT_THUMBNAIL
    : video.thumbnail || DEFAULT_THUMBNAIL;

  try {
    await bot.sendPhoto(TARGET_CHANNEL, thumbUrl, {
      caption,
      parse_mode: 'Markdown',
      reply_markup: replyMarkup
    });

    state.postedIds.add(video.id);
    await restSet(`channelAutoposterPosted/${video.id}`, {
      postedAt: Date.now(),
      channel: TARGET_CHANNEL,
      postUrl: buildPostUrl(video.id)
    });

    console.log(`✅ Posted to ${TARGET_CHANNEL}: ${video.title} (${video.id})`);
    return { ok: true, video };
  } catch (err) {
    console.warn(`⚠️ Thumbnail failed for ${video.id} (${err.message}). Trying DEFAULT_THUMBNAIL...`);
    try {
      await bot.sendPhoto(TARGET_CHANNEL, DEFAULT_THUMBNAIL, {
        caption,
        parse_mode: 'Markdown',
        reply_markup: replyMarkup
      });

      state.postedIds.add(video.id);
      await restSet(`channelAutoposterPosted/${video.id}`, {
        postedAt: Date.now(),
        channel: TARGET_CHANNEL,
        postUrl: buildPostUrl(video.id)
      });

      return { ok: true, video };
    } catch (fallbackErr) {
      console.error(`❌ Failed to post ${video.id}:`, fallbackErr.message);
      state.queue.unshift(video);
      return { ok: false, reason: fallbackErr.message };
    }
  }
}

// ==========================================
// 8. SCHEDULER LOOP
// ==========================================
let schedulerHandle = null;

function restartScheduler() {
  if (schedulerHandle) clearInterval(schedulerHandle);
  const intervalMs = Math.max(1, state.intervalMinutes) * 60 * 1000;
  state.nextPostAt = Date.now() + intervalMs;

  schedulerHandle = setInterval(async () => {
    state.nextPostAt = Date.now() + intervalMs;
    await postNextVideoFromQueue(false);
  }, intervalMs);

  console.log(`⏱️ Scheduler active: every ${state.intervalMinutes} minute(s).`);
}

// ==========================================
// 9. INTERACTIVE INLINE CONTROL PANEL UI
// ==========================================
function getDashboardText() {
  const nextStr = state.paused
    ? 'Paused'
    : state.nextPostAt
    ? `${Math.max(0, Math.ceil((state.nextPostAt - Date.now()) / 60000))} মিনিট পর`
    : 'চালু';

  const btnPreview = state.buttons
    .map((b, i) => `  ${i + 1}. ${formatButtonLabel(b)} → \`${b.urlTemplate}\``)
    .join('\n');

  return [
    `🎛️ *JavaGoat চ্যানেল অটো-পোস্ট কন্ট্রোল প্যানেল (REST)*`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `📢 *চ্যানেল:* \`${TARGET_CHANNEL}\``,
    `⚡ *স্ট্যাটাস:* ${state.paused ? '⏸️ Paused' : '▶️ Running'}`,
    `⏱️ *ইন্টারভ্যাল:* প্রতি *${state.intervalMinutes} মিনিট* পরপর`,
    `⏳ *পরবর্তী পোস্ট:* ${nextStr}`,
    `📋 *কিউতে ভিডিও:* *${state.queue.length}টি* | পোস্ট: *${state.postedIds.size}টি* | কাটা: *${state.skippedIds.size}টি*`,
    `🔀 *পোস্ট অর্ডার:* \`${state.postOrder}\` | *ক্যাপশন:* \`${state.captionMode}\``,
    `🖼️ *থাম্বনেইল:* ${state.useDefaultThumbOnly ? 'Default Only' : 'Video Thumbnail'}`,
    `🔗 *Base URL:* \`${state.websiteBaseUrl}\``,
    ``,
    `🔘 *সক্রিয় বাটন (${state.buttons.length}টি — ১ম উপরে, ২য় নিচে):*`,
    btnPreview || '  কোনো বাটন নেই'
  ].join('\n');
}

function getMainPanelKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '▶️ Post Now', callback_data: 'act:postnow' },
        {
          text: state.paused ? '▶️ Resume' : '⏸️ Pause',
          callback_data: 'act:toggle_pause'
        }
      ],
      [
        { text: `🔘 Buttons (${state.buttons.length})`, callback_data: 'menu:buttons' },
        { text: `⏱️ Interval (${state.intervalMinutes}m)`, callback_data: 'menu:interval' }
      ],
      [
        { text: `📋 Queue (${state.queue.length})`, callback_data: 'menu:queue' },
        { text: '👁️ Test Preview', callback_data: 'act:preview' }
      ],
      [
        { text: '⚙️ More Settings', callback_data: 'menu:settings' },
        { text: '🔄 Sync & Refresh', callback_data: 'act:sync_main' }
      ]
    ]
  };
}

function getButtonsMenuText() {
  const lines = [
    `🔘 *বাটন ম্যানেজার (মোট বাটন: ${state.buttons.length}টি)*`,
    `পোস্ট হওয়ার সময় ১ নম্বর বাটন উপরে এবং ২ নম্বর বাটন নিচে থাকবে।`,
    ``
  ];

  state.buttons.forEach((b, idx) => {
    lines.push(
      `*${idx + 1} নং বাটন:* ${formatButtonLabel(b)} (কালার: \`${b.color}\`)\n   লিংক: \`${b.urlTemplate}\``
    );
  });

  lines.push(
    ``,
    `💡 \`{postUrl}\` দিলে অটোমেটিক \`${state.websiteBaseUrl}<VIDEO_ID>\` লিংক তৈরি হবে।`
  );
  return lines.join('\n');
}

function getButtonsMenuKeyboard() {
  const rows = [];

  state.buttons.forEach((b, idx) => {
    rows.push([
      { text: `${idx + 1}. ${formatButtonLabel(b)}`, callback_data: `btn:info:${idx}` },
      { text: '✏️ Edit', callback_data: `btn:edit:${idx}` },
      { text: '🎨', callback_data: `btn:color:${idx}` },
      { text: '⬆️', callback_data: `btn:up:${idx}` },
      { text: '⬇️', callback_data: `btn:down:${idx}` },
      { text: '🗑️', callback_data: `btn:del:${idx}` }
    ]);
  });

  rows.push([
    { text: '➕ Add Website Post Button', callback_data: 'btn:add_preset_post' },
    { text: '➕ Add Domain Button', callback_data: 'btn:add_preset_domain' }
  ]);
  rows.push([
    { text: '✏️ Custom Button যোগ করুন', callback_data: 'btn:add_custom' },
    { text: '🔙 Back', callback_data: 'menu:main' }
  ]);

  return { inline_keyboard: rows };
}

function getIntervalMenuKeyboard() {
  const presets = [5, 10, 15, 30, 60, 120];
  return {
    inline_keyboard: [
      presets.slice(0, 3).map((m) => ({
        text: `${state.intervalMinutes === m ? '✅ ' : ''}${m} মিনিট`,
        callback_data: `int:set:${m}`
      })),
      presets.slice(3).map((m) => ({
        text: `${state.intervalMinutes === m ? '✅ ' : ''}${m} মিনিট`,
        callback_data: `int:set:${m}`
      })),
      [{ text: '✏️ কাস্টম মিনিট লিখুন', callback_data: 'int:custom' }],
      [{ text: '🔙 Back', callback_data: 'menu:main' }]
    ]
  };
}

function getSettingsMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        {
          text: `📝 Caption: ${state.captionMode.toUpperCase()}`,
          callback_data: 'set:cycle_caption'
        },
        {
          text: `🔀 Order: ${state.postOrder.toUpperCase()}`,
          callback_data: 'set:cycle_order'
        }
      ],
      [
        {
          text: `🖼️ Thumb: ${state.useDefaultThumbOnly ? 'Default' : 'Video'}`,
          callback_data: 'set:toggle_thumb'
        },
        { text: '🔗 Edit Base URL', callback_data: 'set:edit_baseurl' }
      ],
      [
        { text: '✍️ Edit Footer Text', callback_data: 'set:edit_footer' },
        { text: '🧹 Clear Footer', callback_data: 'set:clear_footer' }
      ],
      [{ text: '🔙 Back', callback_data: 'menu:main' }]
    ]
  };
}

function getQueueMenuText() {
  if (state.queue.length === 0) {
    return `📋 *ভিডিও কিউ*\n\nবর্তমানে কিউতে কোনো ভিডিও নেই।\nএখন থেকে \`videos/\` নোডে নতুন ভিডিও এলে অটোমেটিক কিউতে যোগ হবে।`;
  }
  const preview = state.queue
    .slice(0, 10)
    .map((v, i) => `${i + 1}. *${escapeMarkdown(v.title.slice(0, 45))}* (\`${v.id}\`)`)
    .join('\n');
  const more = state.queue.length > 10 ? `\n...আরও ${state.queue.length - 10}টি ভিডিও আছে।` : '';
  return `📋 *কিউতে অপেক্ষমাণ ভিডিও (${state.queue.length}টি):*\n\n${preview}${more}\n\n✂️ নিচের বাটন চেপে যেকোনো ভিডিও কাটতে পারবেন।`;
}

function getQueueMenuKeyboard() {
  const rows = [];

  // প্রথম ৮টি ভিডিওর জন্য সরাসরি কাটুন বাটন
  state.queue.slice(0, 8).forEach((v, idx) => {
    const shortTitle = (v.title || v.id).slice(0, 24);
    rows.push([
      { text: `${idx + 1}. ${shortTitle}`, callback_data: `que:info:${idx}` },
      { text: '✂️ কাটুন', callback_data: `que:cut:${idx}` }
    ]);
  });

  rows.push([
    { text: '▶️ Post Next Now', callback_data: 'act:postnow' },
    { text: '✂️ প্রথমটি কাটুন', callback_data: 'que:skip_first' }
  ]);
  rows.push([
    { text: '🧹 সব কাটুন', callback_data: 'que:clear' },
    { text: '🔙 Back', callback_data: 'menu:main' }
  ]);

  return { inline_keyboard: rows };
}

async function sendOrEditPanel(chatId, messageId, text, replyMarkup) {
  if (messageId) {
    try {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: replyMarkup
      });
      return;
    } catch {
      // একই কন্টেন্ট হলে বা এডিট না করা গেলে নতুন মেসেজ পাঠাবে
    }
  }
  await bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: replyMarkup
  });
}

// ==========================================
// 10. COMMANDS & CALLBACK HANDLERS
// ==========================================
bot.onText(/^\/(start|panel|menu|status)$/, async (msg) => {
  if (!isAdminUser(msg.from?.id)) return;
  userInputState.delete(msg.chat.id);
  await syncVideosFromFirebase();
  await bot.sendMessage(msg.chat.id, getDashboardText(), {
    parse_mode: 'Markdown',
    reply_markup: getMainPanelKeyboard()
  });
});

bot.onText(/^\/buttons$/, async (msg) => {
  if (!isAdminUser(msg.from?.id)) return;
  await bot.sendMessage(msg.chat.id, getButtonsMenuText(), {
    parse_mode: 'Markdown',
    reply_markup: getButtonsMenuKeyboard()
  });
});

bot.on('callback_query', async (query) => {
  const userId = query.from?.id;
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const data = query.data || '';

  if (!isAdminUser(userId)) {
    return bot.answerCallbackQuery(query.id, { text: '⛔ Unauthorized', show_alert: true });
  }

  try {
    if (data === 'menu:main') {
      userInputState.delete(chatId);
      await bot.answerCallbackQuery(query.id);
      return sendOrEditPanel(chatId, messageId, getDashboardText(), getMainPanelKeyboard());
    }

    if (data === 'act:sync_main') {
      await syncVideosFromFirebase();
      await bot.answerCallbackQuery(query.id, { text: '🔄 Synced & Refreshed' });
      return sendOrEditPanel(chatId, messageId, getDashboardText(), getMainPanelKeyboard());
    }

    if (data === 'menu:buttons') {
      await bot.answerCallbackQuery(query.id);
      return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
    }

    if (data.startsWith('btn:edit:')) {
      const idx = Number(data.split(':')[2]);
      const currentBtn = state.buttons[idx];
      if (!currentBtn) {
        return bot.answerCallbackQuery(query.id, { text: 'বাটন পাওয়া যায়নি' });
      }
      userInputState.set(chatId, { type: 'EDIT_BUTTON', index: idx });
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(
        chatId,
        [
          `✏️ *${idx + 1} নং বাটন এডিট করুন*`,
          `বর্তমান: ${formatButtonLabel(currentBtn)} | \`${currentBtn.urlTemplate}\``,
          ``,
          `নতুন তথ্য লিখুন এই ফরম্যাটে:`,
          `\`কালার | নতুন নাম | নতুন লিংক\``,
          `উদাহরণ: \`red | এখনই দেখুন | {postUrl}\``
        ].join('\n'),
        { parse_mode: 'Markdown' }
      );
    }

    if (data.startsWith('btn:color:')) {
      const idx = Number(data.split(':')[2]);
      if (state.buttons[idx]) {
        const current = (state.buttons[idx].color || 'red').toLowerCase();
        const nextIdx = (COLOR_KEYS.indexOf(current) + 1) % COLOR_KEYS.length;
        state.buttons[idx].color = COLOR_KEYS[nextIdx];
        await saveConfig();
        await bot.answerCallbackQuery(query.id, {
          text: `কালার বদলে ${state.buttons[idx].color.toUpperCase()} করা হয়েছে`
        });
        return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
      }
    }

    if (data.startsWith('btn:up:')) {
      const idx = Number(data.split(':')[2]);
      if (idx > 0 && state.buttons[idx]) {
        [state.buttons[idx - 1], state.buttons[idx]] = [state.buttons[idx], state.buttons[idx - 1]];
        await saveConfig();
        await bot.answerCallbackQuery(query.id, { text: '⬆️ বাটন উপরে নেওয়া হয়েছে' });
        return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
      }
      return bot.answerCallbackQuery(query.id, { text: 'এটি ইতিমধ্যে সবার উপরে আছে' });
    }

    if (data.startsWith('btn:down:')) {
      const idx = Number(data.split(':')[2]);
      if (idx >= 0 && idx < state.buttons.length - 1) {
        [state.buttons[idx + 1], state.buttons[idx]] = [state.buttons[idx], state.buttons[idx + 1]];
        await saveConfig();
        await bot.answerCallbackQuery(query.id, { text: '⬇️ বাটন নিচে নামানো হয়েছে' });
        return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
      }
      return bot.answerCallbackQuery(query.id, { text: 'এটি ইতিমধ্যে সবার নিচে আছে' });
    }

    if (data.startsWith('btn:del:')) {
      const idx = Number(data.split(':')[2]);
      if (state.buttons[idx]) {
        state.buttons.splice(idx, 1);
        await saveConfig();
        await bot.answerCallbackQuery(query.id, { text: '🗑️ বাটন মুছে ফেলা হয়েছে' });
        return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
      }
    }

    if (data === 'btn:add_preset_post') {
      state.buttons.push({ text: 'ভিডিও দেখুন', color: 'red', urlTemplate: '{postUrl}' });
      await saveConfig();
      await bot.answerCallbackQuery(query.id, { text: '✅ পোস্ট লিংক বাটন যুক্ত হয়েছে' });
      return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
    }

    if (data === 'btn:add_preset_domain') {
      state.buttons.push({ text: 'ওয়েবসাইট ভিজিট করুন', color: 'blue', urlTemplate: '{domain}' });
      await saveConfig();
      await bot.answerCallbackQuery(query.id, { text: '✅ ওয়েবসাইট বাটন যুক্ত হয়েছে' });
      return sendOrEditPanel(chatId, messageId, getButtonsMenuText(), getButtonsMenuKeyboard());
    }

    if (data === 'btn:add_custom') {
      userInputState.set(chatId, { type: 'ADD_CUSTOM_BUTTON' });
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(
        chatId,
        [
          `✏️ *নতুন কাস্টম বাটন লিখুন এই ফরম্যাটে:*`,
          `\`কালার | বাটনের নাম | লিংক\``,
          ``,
          `উদাহরণ:`,
          `• \`green | এখনই দেখুন | {postUrl}\``,
          `• \`gold | ডাউনলোড করুন | {videoUrl}\``,
          `• \`purple | ওয়েবসাইট | {domain}\``
        ].join('\n'),
        { parse_mode: 'Markdown' }
      );
    }

    if (data.startsWith('btn:info:')) {
      const idx = Number(data.split(':')[2]);
      const b = state.buttons[idx];
      if (b) {
        return bot.answerCallbackQuery(query.id, {
          text: `#${idx + 1} ${b.text} → ${b.urlTemplate}`,
          show_alert: true
        });
      }
    }

    if (data === 'menu:interval') {
      await bot.answerCallbackQuery(query.id);
      return sendOrEditPanel(
        chatId,
        messageId,
        `⏱️ *পোস্ট ইন্টারভ্যাল সেটিংস*\nবর্তমান সময়: প্রতি *${state.intervalMinutes} মিনিট* পরপর`,
        getIntervalMenuKeyboard()
      );
    }

    if (data.startsWith('int:set:')) {
      const mins = Number(data.split(':')[2]);
      if (mins > 0) {
        state.intervalMinutes = mins;
        await saveConfig();
        restartScheduler();
        await bot.answerCallbackQuery(query.id, { text: `✅ ${mins} মিনিট সেট হয়েছে` });
        return sendOrEditPanel(chatId, messageId, getDashboardText(), getMainPanelKeyboard());
      }
    }

    if (data === 'int:custom') {
      userInputState.set(chatId, { type: 'SET_CUSTOM_INTERVAL' });
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(chatId, '⏱️ কত মিনিট পরপর পোস্ট করতে চান? শুধু সংখ্যা লিখুন (যেমন: `25`):', {
        parse_mode: 'Markdown'
      });
    }

    if (data === 'menu:queue') {
      await syncVideosFromFirebase();
      await bot.answerCallbackQuery(query.id);
      return sendOrEditPanel(chatId, messageId, getQueueMenuText(), getQueueMenuKeyboard());
    }

    if (data.startsWith('que:info:')) {
      const idx = Number(data.split(':')[2]);
      const v = state.queue[idx];
      if (v) {
        return bot.answerCallbackQuery(query.id, {
          text: `${v.title} (ID: ${v.id})`,
          show_alert: true
        });
      }
    }

    if (data.startsWith('que:cut:')) {
      const idx = Number(data.split(':')[2]);
      const target = state.queue[idx];
      if (!target) {
        return bot.answerCallbackQuery(query.id, { text: 'ভিডিওটি কিউতে নেই' });
      }
      state.queue.splice(idx, 1);
      await markVideoAsCut(target);
      await bot.answerCallbackQuery(query.id, { text: '✂️ ভিডিও কাটা হয়েছে' });
      return sendOrEditPanel(chatId, messageId, getQueueMenuText(), getQueueMenuKeyboard());
    }

    if (data === 'que:skip_first') {
      if (state.queue.length === 0) {
        return bot.answerCallbackQuery(query.id, { text: 'কিউ খালি আছে' });
      }
      const removed = state.queue.shift();
      await markVideoAsCut(removed);
      await bot.answerCallbackQuery(query.id, { text: `✂️ কাটা হলো: ${removed.title.slice(0, 28)}` });
      return sendOrEditPanel(chatId, messageId, getQueueMenuText(), getQueueMenuKeyboard());
    }

    if (data === 'que:clear') {
      const itemsToCut = [...state.queue];
      state.queue = [];
      for (const item of itemsToCut) {
        await markVideoAsCut(item);
      }
      await bot.answerCallbackQuery(query.id, { text: '🧹 কিউয়ের সব ভিডিও কাটা হয়েছে' });
      return sendOrEditPanel(chatId, messageId, getQueueMenuText(), getQueueMenuKeyboard());
    }

    if (data === 'menu:settings') {
      await bot.answerCallbackQuery(query.id);
      return sendOrEditPanel(
        chatId,
        messageId,
        `⚙️ *অতিরিক্ত সেটিংস*\n\n• Base URL: \`${state.websiteBaseUrl}\`\n• Footer: \`${state.footerText || 'None'}\``,
        getSettingsMenuKeyboard()
      );
    }

    if (data === 'set:cycle_caption') {
      const modes = ['title', 'short', 'full'];
      state.captionMode = modes[(modes.indexOf(state.captionMode) + 1) % modes.length];
      await saveConfig();
      await bot.answerCallbackQuery(query.id, { text: `Caption: ${state.captionMode}` });
      return sendOrEditPanel(
        chatId,
        messageId,
        `⚙️ *অতিরিক্ত সেটিংস*\n\n• Base URL: \`${state.websiteBaseUrl}\`\n• Footer: \`${state.footerText || 'None'}\``,
        getSettingsMenuKeyboard()
      );
    }

    if (data === 'set:cycle_order') {
      const orders = ['oldest', 'newest', 'random'];
      state.postOrder = orders[(orders.indexOf(state.postOrder) + 1) % orders.length];
      sortQueueByOrder();
      await saveConfig();
      await bot.answerCallbackQuery(query.id, { text: `Order: ${state.postOrder}` });
      return sendOrEditPanel(
        chatId,
        messageId,
        `⚙️ *অতিরিক্ত সেটিংস*\n\n• Base URL: \`${state.websiteBaseUrl}\`\n• Footer: \`${state.footerText || 'None'}\``,
        getSettingsMenuKeyboard()
      );
    }

    if (data === 'set:toggle_thumb') {
      state.useDefaultThumbOnly = !state.useDefaultThumbOnly;
      await saveConfig();
      await bot.answerCallbackQuery(query.id, {
        text: state.useDefaultThumbOnly ? 'Default Thumb Only' : 'Video Thumb Enabled'
      });
      return sendOrEditPanel(
        chatId,
        messageId,
        `⚙️ *অতিরিক্ত সেটিংস*\n\n• Base URL: \`${state.websiteBaseUrl}\`\n• Footer: \`${state.footerText || 'None'}\``,
        getSettingsMenuKeyboard()
      );
    }

    if (data === 'set:edit_baseurl') {
      userInputState.set(chatId, { type: 'EDIT_BASE_URL' });
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(
        chatId,
        `🔗 নতুন Website Base URL পাঠান:\nবর্তমান: \`${state.websiteBaseUrl}\``,
        { parse_mode: 'Markdown' }
      );
    }

    if (data === 'set:edit_footer') {
      userInputState.set(chatId, { type: 'EDIT_FOOTER' });
      await bot.answerCallbackQuery(query.id);
      return bot.sendMessage(chatId, '✍️ প্রতিটি পোস্টের নিচে যে ফুটার টেক্সট থাকবে তা লিখুন:');
    }

    if (data === 'set:clear_footer') {
      state.footerText = '';
      await saveConfig();
      await bot.answerCallbackQuery(query.id, { text: 'Footer মুছে ফেলা হয়েছে' });
      return sendOrEditPanel(
        chatId,
        messageId,
        `⚙️ *অতিরিক্ত সেটিংস*\n\n• Base URL: \`${state.websiteBaseUrl}\`\n• Footer: \`None\``,
        getSettingsMenuKeyboard()
      );
    }

    if (data === 'act:toggle_pause') {
      state.paused = !state.paused;
      await saveConfig();
      await bot.answerCallbackQuery(query.id, {
        text: state.paused ? '⏸️ অটো-পোস্ট Paused' : '▶️ অটো-পোস্ট Resumed'
      });
      return sendOrEditPanel(chatId, messageId, getDashboardText(), getMainPanelKeyboard());
    }

    if (data === 'act:postnow') {
      await syncVideosFromFirebase();
      if (state.queue.length === 0) {
        return bot.answerCallbackQuery(query.id, {
          text: '📭 কিউতে বর্তমানে কোনো ভিডিও নেই!',
          show_alert: true
        });
      }
      await bot.answerCallbackQuery(query.id, { text: '🚀 পোস্ট করা হচ্ছে...' });
      const result = await postNextVideoFromQueue(true);
      if (result.ok) {
        await bot.sendMessage(
          chatId,
          `✅ চ্যানেলে পোস্ট হয়েছে: *${escapeMarkdown(result.video.title)}*\n🔗 লিংক: \`${buildPostUrl(result.video.id)}\``,
          { parse_mode: 'Markdown' }
        );
      } else {
        await bot.sendMessage(chatId, `⚠️ পোস্ট করা যায়নি (${result.reason})`);
      }
      return sendOrEditPanel(chatId, messageId, getDashboardText(), getMainPanelKeyboard());
    }

    if (data === 'act:preview') {
      await bot.answerCallbackQuery(query.id);
      const sampleVideo = state.queue[0] || {
        id: '-P8-HXRIpXOTq50V7yd2',
        title: 'Sample Video Preview',
        category: 'Gaming',
        description: 'এটি চ্যানেল পোস্টের একটি টেস্ট প্রিভিউ।',
        thumbnail: DEFAULT_THUMBNAIL,
        videoUrl: 'https://example.com/video.mp4'
      };

      const caption = buildCaption(sampleVideo);
      const replyMarkup = buildInlineKeyboard(sampleVideo);
      const thumbUrl = state.useDefaultThumbOnly
        ? DEFAULT_THUMBNAIL
        : sampleVideo.thumbnail || DEFAULT_THUMBNAIL;

      await bot.sendPhoto(chatId, thumbUrl, {
        caption,
        parse_mode: 'Markdown',
        reply_markup: replyMarkup
      });
      return bot.sendMessage(
        chatId,
        `👁️ উপরের পোস্টটি হলো প্রিভিউ।\nজেনারেটেড পোস্ট লিংক: \`${buildPostUrl(sampleVideo.id)}\``,
        { parse_mode: 'Markdown' }
      );
    }
  } catch (err) {
    console.error('Callback error:', err.message);
    await bot.answerCallbackQuery(query.id, { text: '⚠️ Error occurred' }).catch(() => {});
  }
});

// ==========================================
// 11. INTERACTIVE TEXT INPUT HANDLER
// ==========================================
bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;
  if (!isAdminUser(msg.from?.id)) return;

  const chatId = msg.chat.id;
  const pending = userInputState.get(chatId);
  if (!pending) return;

  const input = msg.text.trim();

  if (pending.type === 'ADD_CUSTOM_BUTTON' || pending.type === 'EDIT_BUTTON') {
    const parts = input.split('|').map((p) => p.trim());
    if (parts.length < 2) {
      return bot.sendMessage(
        chatId,
        '❌ ফরম্যাট সঠিক নয়। এভাবে লিখুন: `red | ভিডিও দেখুন | {postUrl}`',
        { parse_mode: 'Markdown' }
      );
    }

    let color = 'none';
    let text = '';
    let urlTemplate = '{postUrl}';

    if (parts.length >= 3) {
      const c = parts[0].toLowerCase();
      color = COLOR_KEYS.includes(c) ? c : 'none';
      text = parts[1];
      urlTemplate = parts.slice(2).join('|') || '{postUrl}';
    } else {
      text = parts[0];
      urlTemplate = parts[1] || '{postUrl}';
    }

    const btnObj = { color, text, urlTemplate };

    if (pending.type === 'EDIT_BUTTON' && state.buttons[pending.index]) {
      state.buttons[pending.index] = btnObj;
    } else {
      state.buttons.push(btnObj);
    }

    await saveConfig();
    userInputState.delete(chatId);

    return bot.sendMessage(chatId, '✅ বাটন সেভ হয়েছে!', {
      reply_markup: getButtonsMenuKeyboard()
    });
  }

  if (pending.type === 'SET_CUSTOM_INTERVAL') {
    const mins = Number(input);
    if (!mins || mins < 1 || mins > 10080) {
      return bot.sendMessage(chatId, '❌ ১ থেকে ১০০৮০ এর মধ্যে একটি সঠিক সংখ্যা লিখুন।');
    }
    state.intervalMinutes = mins;
    await saveConfig();
    restartScheduler();
    userInputState.delete(chatId);

    return bot.sendMessage(chatId, `✅ পোস্ট ইন্টারভ্যাল *${mins} মিনিট* সেট করা হয়েছে।`, {
      parse_mode: 'Markdown',
      reply_markup: getMainPanelKeyboard()
    });
  }

  if (pending.type === 'EDIT_BASE_URL') {
    if (!input.startsWith('http')) {
      return bot.sendMessage(chatId, '❌ সঠিক URL লিখুন (http বা https দিয়ে শুরু হতে হবে)।');
    }
    state.websiteBaseUrl = input;
    await saveConfig();
    userInputState.delete(chatId);

    return bot.sendMessage(chatId, `✅ Website Base URL আপডেট হয়েছে:\n\`${state.websiteBaseUrl}\``, {
      parse_mode: 'Markdown',
      reply_markup: getMainPanelKeyboard()
    });
  }

  if (pending.type === 'EDIT_FOOTER') {
    state.footerText = input;
    await saveConfig();
    userInputState.delete(chatId);

    return bot.sendMessage(chatId, '✅ পোস্ট ফুটার আপডেট হয়েছে!', {
      reply_markup: getMainPanelKeyboard()
    });
  }
});

// ==========================================
// 12. ERROR HANDLING & STARTUP
// ==========================================
bot.on('polling_error', (err) => {
  console.error('⚠️ Telegram Polling Error:', err.code || '', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Rejection:', reason);
});

(async () => {
  await initFromFirebase();
  startVideoPoller();
  restartScheduler();
  console.log(`🤖 REST Channel Scheduler Bot running for ${TARGET_CHANNEL}`);
})();
