require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const express = require('express');
const axios = require('axios');
const FormData = require('form-data');
const TelegramBot = require('node-telegram-bot-api');
const admin = require('firebase-admin');
const ffmpegPath = require('ffmpeg-static');

// ==========================================
// 1. ENVIRONMENT & CONFIG
// ==========================================
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_USERNAME = (process.env.CHANNEL_USERNAME || '').replace(/^@/, '').trim();
const DATABASE_URL =
  process.env.DATABASE_URL || 'https://free-fire-tournament-94280-default-rtdb.firebaseio.com';
const IMGBB_API_KEY = process.env.IMGBB_API_KEY || '1fc86232b9aea60196b1b53a6fabea5e';
const DEFAULT_UID = process.env.DEFAULT_UID || 'telegram-bot';
const UPLOADER_NAME = process.env.UPLOADER_NAME || 'JavaGoat';
const DEFAULT_THUMBNAIL =
  process.env.DEFAULT_THUMBNAIL || 'https://via.placeholder.com/640x360?text=JavaGoat+Video';
const YUKI_UPLOAD_TG_API = 'https://yukiapi.site/v1/upload-telegram';

if (!BOT_TOKEN || !CHANNEL_USERNAME) {
  console.error('❌ ERROR: BOT_TOKEN এবং CHANNEL_USERNAME অবশ্যই .env ফাইলে সেট করতে হবে।');
  process.exit(1);
}

// ==========================================
// 2. FIREBASE ADMIN INIT (REALTIME DB)
// ==========================================
let serviceAccount;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    serviceAccount = require('./serviceAccountKey.json');
  }
} catch (err) {
  console.error('❌ ERROR: Firebase Service Account লোড বা পার্স করা যায়নি:', err.message);
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: DATABASE_URL
});

const db = admin.database();
const videosRef = db.ref('videos');

// ==========================================
// 3. EXPRESS HEALTH SERVER
// ==========================================
const app = express();

app.get('/', (req, res) => {
  res.status(200).json({
    status: 'running',
    bot: 'JavaGoat Telegram Auto-Poster',
    channel: `@${CHANNEL_USERNAME}`,
    uptime: Math.floor(process.uptime()) + 's'
  });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

app.listen(PORT, () => {
  console.log(`🌐 Health server running on port ${PORT}`);
});

// ==========================================
// 4. TELEGRAM BOT INIT
// ==========================================
const bot = new TelegramBot(BOT_TOKEN, {
  polling: {
    interval: 1500,
    autoStart: true,
    params: { timeout: 10 }
  }
});

const processingIds = new Set();

// ==========================================
// 5. HELPER FUNCTIONS
// ==========================================
function isVideoMessage(msg) {
  if (!msg) return false;
  if (msg.video) return true;
  if (msg.document && msg.document.mime_type && msg.document.mime_type.startsWith('video/')) {
    return true;
  }
  return false;
}

function buildTitleAndDescription(msg) {
  const rawCaption = (msg.caption || '').trim();
  const rawFileName =
    msg.video?.file_name || msg.document?.file_name || `Video #${msg.message_id}`;
  const cleanFileName = rawFileName.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();

  const title = rawCaption
    ? rawCaption.split('\n')[0].trim().slice(0, 120)
    : cleanFileName || `Video #${msg.message_id}`;
  const description = rawCaption || '';

  return { title, description };
}

async function fetchDirectLinkFromYukisbox(postUrl, retries = 2) {
  let lastError;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const payload = new URLSearchParams({ url: postUrl });
      const response = await axios.post(YUKI_UPLOAD_TG_API, payload, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 180000
      });

      const data = response.data;
      if (data && data.success && data.url) {
        return {
          videoUrl: data.url,
          filename: data.filename || 'video.mp4'
        };
      }
      throw new Error(data?.message || 'Invalid response from Yukisbox API');
    } catch (err) {
      lastError = err;
      console.warn(`⚠️ Yukisbox attempt ${attempt} failed for ${postUrl}: ${err.message}`);
      if (attempt <= retries) {
        await new Promise((r) => setTimeout(r, 3000 * attempt));
      }
    }
  }
  throw lastError;
}

function extractFrameWithFFmpeg(videoUrl, outputPath) {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      [
        '-ss', '00:00:01',
        '-i', videoUrl,
        '-frames:v', '1',
        '-q:v', '3',
        '-y',
        outputPath
      ],
      { timeout: 60000 },
      (err) => {
        if (err) return reject(err);
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
          return reject(new Error('Extracted thumbnail frame is empty'));
        }
        resolve(outputPath);
      }
    );
  });
}

async function uploadThumbToImgBB(imagePath) {
  const form = new FormData();
  form.append('image', fs.createReadStream(imagePath));

  const res = await axios.post(`https://api.imgbb.com/1/upload?key=${IMGBB_API_KEY}`, form, {
    headers: form.getHeaders(),
    timeout: 30000
  });

  if (res.data && res.data.success && res.data.data?.url) {
    return res.data.data.url;
  }
  throw new Error('ImgBB returned unsuccessful response');
}

async function generateAutoThumbnail(videoUrl, messageId) {
  const tmpFile = path.join(os.tmpdir(), `jg_thumb_${messageId}_${Date.now()}.jpg`);
  try {
    console.log(`🖼️ Extracting thumbnail frame for message_id=${messageId}...`);
    await extractFrameWithFFmpeg(videoUrl, tmpFile);
    const imgUrl = await uploadThumbToImgBB(tmpFile);
    console.log(`✅ Auto-thumbnail uploaded to ImgBB: ${imgUrl}`);
    return imgUrl;
  } catch (err) {
    console.warn(`⚠️ Auto-thumbnail failed (${err.message}). Using default thumbnail.`);
    return DEFAULT_THUMBNAIL;
  } finally {
    fs.unlink(tmpFile, () => {});
  }
}

async function isAlreadyPosted(messageId) {
  const snap = await videosRef.get();
  if (!snap.exists()) return false;
  const val = snap.val() || {};
  return Object.values(val).some((item) => item && item.telegramMessageId === messageId);
}

// ==========================================
// 6. CHANNEL POST LISTENER
// ==========================================
bot.on('channel_post', async (msg) => {
  const messageId = msg.message_id;
  const chatUsername = (msg.chat?.username || '').toLowerCase();

  if (chatUsername && chatUsername !== CHANNEL_USERNAME.toLowerCase()) return;
  if (!isVideoMessage(msg)) return;
  if (!messageId || processingIds.has(messageId)) return;

  processingIds.add(messageId);

  try {
    if (await isAlreadyPosted(messageId)) {
      console.log(`⏭️ Skipped duplicate post: message_id=${messageId}`);
      return;
    }

    const postUrl = `https://t.me/${CHANNEL_USERNAME}/${messageId}`;
    const { title, description } = buildTitleAndDescription(msg);

    console.log(`📥 New video detected: ${postUrl} | Title: "${title}"`);

    const { videoUrl } = await fetchDirectLinkFromYukisbox(postUrl);
    const thumbnailUrl = await generateAutoThumbnail(videoUrl, messageId);

    const newVideoData = {
      title,
      description,
      category: null,
      uploader: UPLOADER_NAME,
      thumbnail: thumbnailUrl,
      videoUrl,
      videoSource: 'link',
      videoType: 'direct',
      downloadLink: videoUrl,
      views: 0,
      featured: false,
      uid: DEFAULT_UID,
      timestamp: Date.now(),
      telegramMessageId: messageId,
      telegramPostUrl: postUrl,
      directLink: {
        enabled: false,
        url: null,
        timer: 30,
        message: null
      }
    };

    const pushedRef = await videosRef.push(newVideoData);
    console.log(`🚀 Posted to JavaGoat! Firebase Key: ${pushedRef.key}`);
  } catch (err) {
    console.error(`❌ Failed to process message_id=${messageId}:`, err.message);
  } finally {
    processingIds.delete(messageId);
  }
});

// ==========================================
// 7. ERROR HANDLING
// ==========================================
bot.on('polling_error', (err) => {
  console.error('⚠️ Telegram Polling Error:', err.code || '', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Rejection:', reason);
});

console.log(`🤖 JavaGoat Bot started! Listening to @${CHANNEL_USERNAME}...`);
