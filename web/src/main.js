import './main.css';
import { adjustContrast, ditherImage, decodeProcessedData, processImageData } from './dithering.js';
import { PaintManager } from './paint.js';
import { CropManager } from './crop.js';
import { rleCompressMTU } from './rle.js';
import { refreshGallery, uploadImage, uploadRle, formatStorage, handleFileMessage } from './gallery.js';
import { Dfu, enterDfuMode } from './dfu.js';

let bleDevice, gattServer, inBootloader;
let epdService, epdCharacteristic;
let startTime, msgIndex, appVersion;
let canvas, ctx, textDecoder;
let paintManager, cropManager;
let rleSupport;
let gallerySupported = false;

export const EpdCmd = {
  SET_PINS: 0x00,
  INIT: 0x01,
  CLEAR: 0x02,
  SEND_CMD: 0x03,
  SEND_DATA: 0x04,
  REFRESH: 0x05,
  SLEEP: 0x06,

  SET_TIME: 0x20,

  WRITE_IMG: 0x30, // v1.6

  SHOW_IMAGE: 0x40,
  SET_GALLERY_MODE: 0x41,

  FSSTAT: 0x80,
  DIR: 0x81,
  UPLOAD: 0x82,
  DOWNLOAD: 0x83,
  DELETE: 0x84,
  FORMAT: 0x85,

  SET_CONFIG: 0x90,
  SYS_RESET: 0x91,
  SYS_SLEEP: 0x92,
  CFG_ERASE: 0x99,
};

const canvasSizes = [
  { name: '1.54_152_152', width: 152, height: 152 },
  { name: '1.54_200_200', width: 200, height: 200 },
  { name: '2.13_104_212', width: 104, height: 212 },
  { name: '2.13_122_250', width: 122, height: 250 },
  { name: '2.66_152_296', width: 152, height: 296 },
  { name: '2.66_184_360', width: 184, height: 360 },
  { name: '2.9_128_296', width: 128, height: 296 },
  { name: '2.9_168_384', width: 168, height: 384 },
  { name: '3.5_184_384', width: 184, height: 384 },
  { name: '3.5_360_600', width: 360, height: 600 },
  { name: '3.7_240_416', width: 240, height: 416 },
  { name: '3.7_280_480', width: 280, height: 480 },
  { name: '3.97_800_480', width: 800, height: 480 },
  { name: '3.98_768_552', width: 768, height: 552 },
  { name: '4.2_400_300', width: 400, height: 300 },
  { name: '5.79_792_272', width: 792, height: 272 },
  { name: '5.83_600_448', width: 600, height: 448 },
  { name: '5.83_648_480', width: 648, height: 480 },
  { name: '7.5_640_384', width: 640, height: 384 },
  { name: '7.5_800_480', width: 800, height: 480 },
  { name: '7.5_880_528', width: 880, height: 528 },
  { name: '10.2_960_640', width: 960, height: 640 },
  { name: '10.85_1360_480', width: 1360, height: 480 },
  { name: '11.6_960_640', width: 960, height: 640 },
  { name: '4.0E6_600_400', width: 600, height: 400 },
  { name: '7.3E6_800_480', width: 800, height: 480 },
];

function hex2bytes(hex) {
  for (var bytes = [], c = 0; c < hex.length; c += 2)
    bytes.push(parseInt(hex.substr(c, 2), 16));
  return new Uint8Array(bytes);
}

function bytes2hex(data) {
  return new Uint8Array(data).reduce(
    function (memo, i) {
      return memo + ("0" + i.toString(16)).slice(-2);
    }, "");
}

function intToHex(intIn) {
  let stringOut = ("0000" + intIn.toString(16)).substr(-4)
  return stringOut.substring(2, 4) + stringOut.substring(0, 2);
}

function resetVariables() {
  gattServer = null;
  epdService = null;
  epdCharacteristic = null;
  inBootloader = false;
  msgIndex = 0;
  rleSupport = false;
  document.getElementById("log").value = '';
}

let writeQueue = Promise.resolve();

export function write(cmd, data, withResponse = true) {
  writeQueue = writeQueue.then(async () => {
    if (!epdCharacteristic) {
      addLog("服务不可用，请检查蓝牙连接");
      return false;
    }
    let payload = [cmd];
    if (data) {
      if (typeof data == 'string') data = hex2bytes(data);
      if (data instanceof Uint8Array) data = Array.from(data);
      payload.push(...data)
    }
    addLog(bytes2hex(payload), '⇑');
    try {
      if (withResponse)
        await epdCharacteristic.writeValueWithResponse(Uint8Array.from(payload));
      else
        await epdCharacteristic.writeValueWithoutResponse(Uint8Array.from(payload));
    } catch (e) {
      console.error(e);
      if (e.message) addLog("write: " + e.message);
      return false;
    }
    return true;
  });
  return writeQueue;
}

async function writeImage(data, step = 'bw') {
  const chunkSize = document.getElementById('mtusize').value - 2;
  const interleavedCount = document.getElementById('interleavedcount').value;
  let noReplyCount = interleavedCount;
  let totalRleLength = 0;
  const stepText = step === 'bw' ? '数据块' : '红色块';

  // Use RLE only when its complete encoded stream is smaller than the
  // original data. Each RLE chunk contains complete codes.
  const rleChunks = rleSupport ? rleCompressMTU(data, chunkSize) : null;
  const rleLength = rleChunks ? rleChunks.reduce((total, chunk) => total + chunk.length, 0) : data.length;
  const useRle = rleSupport && rleLength < data.length;
  const totalChunks = useRle ? rleChunks.length : Math.ceil(data.length / chunkSize);

  for (let i = 0; i < totalChunks; i++) {
    let chunk;
    if (useRle) {
      chunk = rleChunks[i];
      totalRleLength += chunk.length;
    } else {
      const off = i * chunkSize;
      chunk = data.slice(off, off + chunkSize);
    }

    const currentTime = (new Date().getTime() - startTime) / 1000.0;
    setStatus(`${stepText}: ${i + 1}/${totalChunks}, 总用时: ${currentTime}s`);

    const payload = [
      rleSupport
        ?
        (step === 'bw' ? 0x00 : 0x01) | (i === 0 ? 0x02 : 0x00) | (useRle ? 0x04 : 0x00)
        :
        (step === 'bw' ? 0x0F : 0x00) | (i === 0 ? 0x00 : 0xF0)
      ,
      ...chunk,
    ];
    if (noReplyCount > 0) {
      await write(EpdCmd.WRITE_IMG, payload, false);
      noReplyCount--;
    } else {
      await write(EpdCmd.WRITE_IMG, payload, true);
      noReplyCount = interleavedCount;
    }
  }
}

async function setDriver() {
  await write(EpdCmd.SET_PINS, document.getElementById("epdpins").value);
  await write(EpdCmd.INIT, document.getElementById("epddriver").value);
}

async function syncTime(mode) {
  if (mode === 2) {
    if (!confirm('提醒：时钟模式目前使用全刷实现，此功能目前多用于修复老化屏残影问题，不建议长期开启，是否继续？')) return;
  }
  if (mode === 3 && checkUC8159()) return;
  const timestamp = new Date().getTime() / 1000;
  const data = new Uint8Array([
    (timestamp >> 24) & 0xFF,
    (timestamp >> 16) & 0xFF,
    (timestamp >> 8) & 0xFF,
    timestamp & 0xFF,
    -(new Date().getTimezoneOffset() / 60),
    mode
  ]);
  if (await write(EpdCmd.SET_TIME, data)) {
    addLog("时间已同步！");
    addLog("屏幕刷新完成前请不要操作。");
  }
}

async function clearScreen() {
  if (confirm('确认清除屏幕内容?')) {
    await write(EpdCmd.CLEAR);
    addLog("清屏指令已发送！");
    addLog("屏幕刷新完成前请不要操作。");
  }
}

async function sendcmd() {
  const cmdTXT = document.getElementById('cmdTXT').value;
  if (cmdTXT == '') return;
  const bytes = hex2bytes(cmdTXT);
  await write(bytes[0], bytes.length > 1 ? bytes.slice(1) : null);
}

function checkUC8159(notify = true) {
  const UC8159_DRIVERS = ['08', '09', '0e', '0f'];
  if (!UC8159_DRIVERS.includes(document.getElementById('epddriver').value)) return false;
  addLog('相册暂不支持 UC8159 面板');
  if (notify) {
    alert('相册暂不支持 UC8159 面板，请使用普通图片发送功能。');
  }
  return true;
}

function convertUC8159(blackWhiteData, redWhiteData) {
  const halfLength = blackWhiteData.length;
  let payloadData = new Uint8Array(halfLength * 4);
  let payloadIdx = 0;
  let black_data, color_data, data;
  for (let i = 0; i < halfLength; i++) {
    black_data = blackWhiteData[i];
    color_data = redWhiteData[i];
    for (let j = 0; j < 8; j++) {
      if ((color_data & 0x80) == 0x00) data = 0x04;  // red
      else if ((black_data & 0x80) == 0x00) data = 0x00;  // black
      else data = 0x03;  // white
      data = (data << 4) & 0xFF;
      black_data = (black_data << 1) & 0xFF;
      color_data = (color_data << 1) & 0xFF;
      j++;
      if ((color_data & 0x80) == 0x00) data |= 0x04;  // red
      else if ((black_data & 0x80) == 0x00) data |= 0x00;  // black
      else data |= 0x03;  // white
      black_data = (black_data << 1) & 0xFF;
      color_data = (color_data << 1) & 0xFF;
      payloadData[payloadIdx++] = data;
    }
  }
  return payloadData;
}

async function sendimg() {
  if (cropManager.isCropMode()) {
    alert("请先完成图片裁剪！发送已取消。");
    return;
  }

  const canvasSize = document.getElementById('canvasSize').value;
  const ditherMode = document.getElementById('ditherMode').value;
  const epdDriverSelect = document.getElementById('epddriver');
  const selectedOption = epdDriverSelect.options[epdDriverSelect.selectedIndex];

  if (selectedOption.getAttribute('data-size') !== canvasSize) {
    if (!confirm("警告：画布尺寸和驱动不匹配，是否继续？")) return;
  }
  if (selectedOption.getAttribute('data-color') !== ditherMode) {
    if (!confirm("警告：颜色模式和驱动不匹配，是否继续？")) return;
  }

  startTime = new Date().getTime();
  const status = document.getElementById("status");
  status.parentElement.style.display = "block";

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const processedData = processImageData(imageData, ditherMode);

  updateButtonStatus(true);

  await write(EpdCmd.INIT);

  if (ditherMode === 'threeColor') {
    const halfLength = Math.floor(processedData.length / 2);
    const blackWhiteData = processedData.slice(0, halfLength);
    const redWhiteData = processedData.slice(halfLength);
    if (['08', '09', '0e', '0f'].includes(epdDriverSelect.value)) {
      await writeImage(convertUC8159(blackWhiteData, redWhiteData), 'bw');
    } else {
      await writeImage(blackWhiteData, 'bw');
      await writeImage(redWhiteData, 'red');
    }
  } else if (ditherMode === 'blackWhiteColor') {
    if (['08', '09', '0e', '0f'].includes(epdDriverSelect.value)) {
      const emptyData = new Uint8Array(processedData.length).fill(0xFF);
      await writeImage(convertUC8159(processedData, emptyData), 'bw');
    } else {
      await writeImage(processedData, 'bw');
    }
  } else if (ditherMode === 'fourColor' || ditherMode === 'sixColor') {
    await writeImage(processedData, 'bw');
  } else {
    addLog("当前固件不支持此颜色模式。");
    updateButtonStatus();
    return;
  }

  await write(EpdCmd.REFRESH);
  updateButtonStatus();

  const sendTime = (new Date().getTime() - startTime) / 1000.0;
  addLog(`发送完成！耗时: ${sendTime}s`);
  setStatus(`发送完成！耗时: ${sendTime}s`);
  addLog("屏幕刷新完成前请不要操作。");
  setTimeout(() => {
    status.parentElement.style.display = "none";
  }, 5000);
}

function downloadDataArray() {
  if (cropManager.isCropMode()) {
    alert("请先完成图片裁剪！下载已取消。");
    return;
  }

  const mode = document.getElementById('ditherMode').value;
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const processedData = processImageData(imageData, mode);

  if (mode === 'sixColor' && processedData.length !== canvas.width * canvas.height) {
    console.log(`错误：预期${canvas.width * canvas.height}字节，但得到${processedData.length}字节`);
    addLog('数组大小不匹配。请检查图像尺寸和模式。');
    return;
  }

  const dataLines = [];
  for (let i = 0; i < processedData.length; i++) {
    const hexValue = (processedData[i] & 0xff).toString(16).padStart(2, '0');
    dataLines.push(`0x${hexValue}`);
  }

  const formattedData = [];
  for (let i = 0; i < dataLines.length; i += 16) {
    formattedData.push(dataLines.slice(i, i + 16).join(', '));
  }

  const colorModeValue = mode === 'sixColor' ? 0 : mode === 'fourColor' ? 1 : mode === 'blackWhiteColor' ? 2 : 3;
  const arrayContent = [
    'const uint8_t imageData[] PROGMEM = {',
    formattedData.join(',\n'),
    '};',
    `const uint16_t imageWidth = ${canvas.width};`,
    `const uint16_t imageHeight = ${canvas.height};`,
    `const uint8_t colorMode = ${colorModeValue};`
  ].join('\n');

  const blob = new Blob([arrayContent], { type: 'text/plain' });
  const link = document.createElement('a');
  link.download = 'imagedata.h';
  link.href = URL.createObjectURL(blob);
  link.click();
  URL.revokeObjectURL(link.href);
}

async function setGalleryMode() {
  const mode = parseInt(document.getElementById('gallerymode').value);
  if (await write(EpdCmd.SET_GALLERY_MODE, [mode])) {
    addLog(`相册刷新模式已设置: ${document.getElementById('gallerymode').selectedOptions[0].text}`);
  }
}

async function saveToGallery() {
  if (cropManager.isCropMode()) {
    alert("请先完成图片裁剪！");
    return;
  }
  if (checkUC8159()) return;

  const ditherMode = document.getElementById('ditherMode').value;
  if (ditherMode === 'sixColor') {
    addLog("当前固件不支持此颜色模式。");
    return;
  }

  let name = prompt("输入相册文件名：", "img_" + Date.now());
  if (!name) return;
  name = name.trim().replace(/[\\/:*?"<>|]/g, '_');
  if (!name) return;
  if (!name.endsWith('.rle')) name += '.rle';

  updateButtonStatus(true);

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const processedData = processImageData(imageData, ditherMode);
  const totalPixels = canvas.width * canvas.height;

  if (await uploadImage(name, processedData, ditherMode, totalPixels)) {
    addLog(`已存入相册: ${name}`);
  }
  updateButtonStatus();
}

function requestDfuDevice() {
  return navigator.bluetooth.requestDevice({
    filters: [{ services: ['0000fe59-0000-1000-8000-00805f9b34fb'] }]
  });
}

async function selectDfu() {
  try {
    const device = await requestDfuDevice();
    device.addEventListener('gattserverdisconnected', disconnect);
    gattServer = await device.gatt.connect();
    bleDevice = device;
    inBootloader = true;
    addLog('已连接 DFU 设备: ' + device.name);
    updateButtonStatus();
  } catch (e) {
    console.error(e);
    if (e.message) addLog('selectDfu: ' + e.message);
  }
}

async function selectBootloader() {
  addLog('设备已进入固件升级模式，请在弹出的窗口中选择名为 DfuTarg 的设备');
  const device = await requestDfuDevice();
  addLog('已选择: ' + device.name);
  await device.gatt.connect();
  return device;
}

async function updateFirmware() {
  const file = document.getElementById('firmwareFile').files[0];
  if (!file) {
    addLog('请先选择固件包');
    return;
  }
  if (!inBootloader && !confirm('确定要升级固件吗？\n设备会重启进入固件升级模式，并再次弹出设备选择框，请选择名为 DfuTarg 的设备。\n升级过程中请不要断开连接或关闭页面！')) return;
  const bar = document.getElementById('firmwareprogress').firstElementChild;
  const status = document.getElementById('firmwarestatus');
  updateButtonStatus(true);
  bar.classList.remove('failed');
  bar.style.width = 0;
  status.innerText = '0%';
  try {
    let device = bleDevice;
    if (!inBootloader) {
      await enterDfuMode(device);
      device = await selectBootloader();
    }
    const dfu = new Dfu(device, addLog);
    await dfu.uploadFirmware(file, (percent) => {
      bar.style.width = percent + '%';
      status.innerText = percent + '%';
    });
    bar.style.width = '100%';
    status.innerText = '成功';
    addLog('固件升级完成！');
  } catch (e) {
    console.error(e);
    addLog('固件升级失败: ' + e.message);
    addLog('若设备无响应，请重新上电后再试。');
    bar.classList.add('failed');
    bar.style.width = '100%';
    status.innerText = '失败';
  }
  updateButtonStatus();
}

function updateGalleryUI() {
  const connected = gattServer != null && gattServer.connected;
  const show = connected && gallerySupported;
  document.getElementById('gallerymodebutton').style.display = show ? '' : 'none';
  document.getElementById('gallerypanel').style.display = show ? '' : 'none';
  document.getElementById('savegallerybutton').style.display = show ? '' : 'none';
}

function setGallerySupported(supported) {
  gallerySupported = supported;
  updateGalleryUI();
}

function updateButtonStatus(forceDisabled = false) {
  const connected = gattServer != null && gattServer.connected;
  const status = forceDisabled ? 'disabled' : (connected ? null : 'disabled');
  document.getElementById("reconnectbutton").disabled = (gattServer == null || gattServer.connected) ? 'disabled' : null;
  document.getElementById("sendcmdbutton").disabled = status;
  document.getElementById("calendarmodebutton").disabled = status;
  document.getElementById("clockmodebutton").disabled = status;
  document.getElementById("gallerymodebutton").disabled = status;
  document.getElementById("clearscreenbutton").disabled = status;
  document.getElementById("sendimgbutton").disabled = status;
  document.getElementById("savegallerybutton").disabled = status;
  document.getElementById("updatefirmwarebutton").disabled = status;
  document.getElementById("setDriverbutton").disabled = status;
  document.getElementById("gallerymode").disabled = status;
  updateGalleryUI();
}

function disconnect() {
  updateButtonStatus();
  resetVariables();
  addLog('已断开连接.');
  document.getElementById("connectbutton").innerHTML = '连接';
}

async function preConnect() {
  if (gattServer != null && gattServer.connected) {
    if (bleDevice != null && bleDevice.gatt.connected) {
      bleDevice.gatt.disconnect();
    }
  }
  else {
    resetVariables();
    try {
      bleDevice = await navigator.bluetooth.requestDevice({
        optionalServices: ['62750001-d828-918d-fb46-b6c11c675aec', '0000fe59-0000-1000-8000-00805f9b34fb'],
        acceptAllDevices: true
      });
    } catch (e) {
      console.error(e);
      if (e.message) addLog("requestDevice: " + e.message);
      addLog("请检查蓝牙是否已开启，且使用的浏览器支持蓝牙！建议使用以下浏览器：");
      addLog("• 电脑: Chrome/Edge");
      addLog("• Android: Chrome/Edge");
      addLog("• iOS: Bluefy 浏览器");
      return;
    }

    await bleDevice.addEventListener('gattserverdisconnected', disconnect);
    setTimeout(async function () { await connect(); }, 300);
  }
}

async function reConnect() {
  if (bleDevice != null && bleDevice.gatt.connected)
    bleDevice.gatt.disconnect();
  resetVariables();
  addLog("正在重连");
  setTimeout(async function () { await connect(); }, 300);
}

const notifyHandlers = [];

function onNotify(handler) {
  notifyHandlers.push(handler);
}

function handleNotify(value, idx) {
  const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  for (const handler of notifyHandlers) {
    if (handler(data, idx) === true) return;
  }
}

function handleDeviceMessage(data, idx) {
  if (idx == 0) {
    addLog(`收到配置：${bytes2hex(data)}`);
    const epdpins = document.getElementById("epdpins");
    const epddriver = document.getElementById("epddriver");
    epdpins.value = bytes2hex(data.slice(0, 7));
    if (data.length > 10) epdpins.value += bytes2hex(data.slice(10, 11));
    epddriver.value = bytes2hex(data.slice(7, 8));
    updateDitcherOptions();

    checkUC8159(false);
    const supported = data.length > 13 && data[13] !== 0xFF;
    setGallerySupported(supported);
    if (supported) {
      document.getElementById('gallerymode').value = data[13];
      refreshGallery();
    }
  } else {
    if (textDecoder == null) textDecoder = new TextDecoder();
    const msg = textDecoder.decode(data);
    addLog(msg, '⇓');
    if (msg.startsWith('mtu=') && msg.length > 4) {
      const mtuSize = parseInt(msg.substring(4));
      document.getElementById('mtusize').value = mtuSize;
      addLog(`MTU 已更新为: ${mtuSize}`);
      if (msg.includes('rle=1')) {
        rleSupport = true;
        addLog('已开启 RLE 压缩传输支持');
      }
    } else if (msg.startsWith('t=') && msg.length > 2) {
      const t = parseInt(msg.substring(2)) + new Date().getTimezoneOffset() * 60;
      addLog(`远端时间: ${new Date(t * 1000).toLocaleString()}`);
      addLog(`本地时间: ${new Date().toLocaleString()}`);
    }
  }
  return true;
}

async function connect() {
  if (bleDevice == null || epdCharacteristic != null) return;

  for (let count = 1; count <= 3; count++) {
    try {
      addLog("正在连接: " + bleDevice.name);
      gattServer = await bleDevice.gatt.connect();
      addLog('  找到 GATT Server');
      epdService = await gattServer.getPrimaryService('62750001-d828-918d-fb46-b6c11c675aec');
      addLog('  找到 EPD Service');
      epdCharacteristic = await epdService.getCharacteristic('62750002-d828-918d-fb46-b6c11c675aec');
      addLog('  找到 Characteristic');
      break;
    } catch (e) {
      console.error(e);
      if (e.message) addLog("connect: " + e.message);
      if (count == 3) {
        disconnect();
        return;
      }
      addLog('  重试 ' + count + '/2');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  try {
    const versionCharacteristic = await epdService.getCharacteristic('62750003-d828-918d-fb46-b6c11c675aec');
    const versionData = await versionCharacteristic.readValue();
    appVersion = versionData.getUint8(0);
    addLog(`固件版本: 0x${appVersion.toString(16)}`);
  } catch (e) {
    console.error(e);
    appVersion = 0x15;
  }

  if (appVersion < 0x16) {
    const oldURL = "https://tsl0922.github.io/EPD-nRF5/v1.5";
    alert("!!!注意!!!\n当前固件版本过低，可能无法正常使用部分功能，建议升级到最新版本。");
    if (confirm('是否访问旧版本上位机？')) location.href = oldURL;
    setTimeout(() => {
      addLog(`如遇到问题，可访问旧版本上位机: ${oldURL}`);
    }, 500);
  }

  try {
    await epdCharacteristic.startNotifications();
    epdCharacteristic.addEventListener('characteristicvaluechanged', (event) => {
      handleNotify(event.target.value, msgIndex++);
    });
  } catch (e) {
    console.error(e);
    if (e.message) addLog("startNotifications: " + e.message);
  }

  await write(EpdCmd.INIT);

  document.getElementById("connectbutton").innerHTML = '断开';
  updateButtonStatus();
}

function setStatus(statusText) {
  document.getElementById("status").innerHTML = statusText;
}

export function addLog(logTXT, action = '') {
  const log = document.getElementById("log");
  const now = new Date();
  const time = String(now.getHours()).padStart(2, '0') + ":" +
    String(now.getMinutes()).padStart(2, '0') + ":" +
    String(now.getSeconds()).padStart(2, '0') + " ";

  const logEntry = document.createElement('div');
  const timeSpan = document.createElement('span');
  logEntry.className = 'log-line';
  timeSpan.className = 'time';
  timeSpan.textContent = time;
  logEntry.appendChild(timeSpan);

  if (action !== '') {
    const actionSpan = document.createElement('span');
    actionSpan.className = 'action';
    actionSpan.innerHTML = action;
    logEntry.appendChild(actionSpan);
  }
  logEntry.appendChild(document.createTextNode(logTXT));

  log.appendChild(logEntry);
  log.scrollTop = log.scrollHeight;

  while (log.childNodes.length > 20) {
    log.removeChild(log.firstChild);
  }
}

function clearLog() {
  document.getElementById("log").innerHTML = '';
}

export function fillCanvas(style) {
  ctx.fillStyle = style;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

export function setCanvasTitle(title) {
  const canvasTitle = document.querySelector('.canvas-title');
  if (canvasTitle) {
    canvasTitle.innerText = title;
    canvasTitle.style.display = title && title !== '' ? 'block' : 'none';
  }
}

function updateImage() {
  const imageFile = document.getElementById('imageFile');
  if (imageFile.files.length == 0) {
    fillCanvas('white');
    return;
  }

  const image = new Image();
  image.onload = function () {
    URL.revokeObjectURL(this.src);
    if (image.width / image.height == canvas.width / canvas.height) {
      if (cropManager.isCropMode()) cropManager.exitCropMode();
      ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, canvas.width, canvas.height);
      convertDithering();
    } else {
      alert(`图片宽高比例与画布不匹配，将进入裁剪模式。\n请放大图片后移动图片使其充满画布, 再点击"完成"按钮。`);
      paintManager.setActiveTool(null, '');
      cropManager.initializeCrop();
    }
  };
  image.src = URL.createObjectURL(imageFile.files[0]);
}

function updateCanvasSize() {
  const selectedSizeName = document.getElementById('canvasSize').value;
  const selectedSize = canvasSizes.find(size => size.name === selectedSizeName);

  canvas.width = selectedSize.width;
  canvas.height = selectedSize.height;

  updateImage();
}

function updateDitcherOptions() {
  const epdDriverSelect = document.getElementById('epddriver');
  const selectedOption = epdDriverSelect.options[epdDriverSelect.selectedIndex];
  const colorMode = selectedOption.getAttribute('data-color');
  const canvasSize = selectedOption.getAttribute('data-size');

  if (colorMode) document.getElementById('ditherMode').value = colorMode;
  if (canvasSize) document.getElementById('canvasSize').value = canvasSize;

  updateCanvasSize(); // always update image
}

function rotateCanvas() {
  const currentWidth = canvas.width;
  const currentHeight = canvas.height;

  // Capture current canvas content
  const imageData = ctx.getImageData(0, 0, currentWidth, currentHeight);

  // Swap canvas dimensions
  canvas.width = currentHeight;
  canvas.height = currentWidth;

  // Create temporary canvas for rotation
  const tempCanvas = document.createElement('canvas');
  tempCanvas.width = currentWidth;
  tempCanvas.height = currentHeight;
  const tempCtx = tempCanvas.getContext('2d');
  tempCtx.putImageData(imageData, 0, 0);

  // Draw rotated image on the resized canvas
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(90 * Math.PI / 180);
  ctx.drawImage(tempCanvas, -currentWidth / 2, -currentHeight / 2);
  ctx.setTransform(1, 0, 0, 1, 0, 0); // Reset transform

  paintManager.clearHistory(); // Clear history as canvas size changed
  paintManager.clearElements(); // Clear stored text positions and line segments
  paintManager.saveToHistory(); // Save rotated canvas to history
}

function clearCanvas() {
  if (confirm('清除画布内容?')) {
    fillCanvas('white');
    paintManager.clearElements(); // Clear stored text positions and line segments
    if (cropManager.isCropMode()) cropManager.exitCropMode();
    paintManager.saveToHistory(); // Save cleared canvas to history
    return true;
  }
  return false;
}

function convertDithering() {
  paintManager.redrawTextElements();
  paintManager.redrawLineSegments();

  const contrast = parseFloat(document.getElementById('ditherContrast').value);
  const currentImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const imageData = new ImageData(
    new Uint8ClampedArray(currentImageData.data),
    currentImageData.width,
    currentImageData.height
  );

  adjustContrast(imageData, contrast);

  const alg = document.getElementById('ditherAlg').value;
  const strength = parseFloat(document.getElementById('ditherStrength').value);
  const mode = document.getElementById('ditherMode').value;
  const processedData = processImageData(ditherImage(imageData, alg, strength, mode), mode);
  const finalImageData = decodeProcessedData(processedData, canvas.width, canvas.height, mode);
  ctx.putImageData(finalImageData, 0, 0);

  paintManager.saveToHistory(); // Save dithered image to history
}

function applyDither() {
  cropManager.finishCrop(() => convertDithering());
}

function initEventHandlers() {
  document.getElementById("ditherStrength").addEventListener("input", (e) => {
    document.getElementById("ditherStrengthValue").innerText = parseFloat(e.target.value).toFixed(1);
    applyDither();
  });
  document.getElementById("ditherContrast").addEventListener("input", (e) => {
    document.getElementById("ditherContrastValue").innerText = parseFloat(e.target.value).toFixed(1);
    applyDither();
  });

  document.getElementById('connectbutton').addEventListener('click', preConnect);
  document.getElementById('reconnectbutton').addEventListener('click', reConnect);
  document.getElementById('clearlogbutton').addEventListener('click', clearLog);
  document.getElementById('epddriver').addEventListener('change', updateDitcherOptions);
  document.getElementById('setDriverbutton').addEventListener('click', setDriver);

  document.getElementById('calendarmodebutton').addEventListener('click', () => syncTime(1));
  document.getElementById('clockmodebutton').addEventListener('click', () => syncTime(2));
  document.getElementById('gallerymodebutton').addEventListener('click', () => syncTime(3));
  document.getElementById('clearscreenbutton').addEventListener('click', clearScreen);
  document.getElementById('sendcmdbutton').addEventListener('click', sendcmd);

  document.getElementById('imageFile').addEventListener('change', updateImage);
  document.getElementById('canvasSize').addEventListener('change', updateCanvasSize);
  document.getElementById('ditherMode').addEventListener('change', applyDither);
  document.getElementById('ditherAlg').addEventListener('change', applyDither);
  document.getElementById('rotatecanvasbutton').addEventListener('click', rotateCanvas);
  document.getElementById('clearcanvasbutton').addEventListener('click', clearCanvas);
  document.getElementById('downloadarraybutton').addEventListener('click', downloadDataArray);
  document.getElementById('sendimgbutton').addEventListener('click', sendimg);
  document.getElementById('finishcropbutton').addEventListener('click', applyDither);

  document.getElementById('gallerymode').addEventListener('change', setGalleryMode);
  document.getElementById('savegallerybutton').addEventListener('click', saveToGallery);
  document.getElementById('uploadimagebutton').addEventListener('click', uploadRle);
  document.getElementById('refreshgallerybutton').addEventListener('click', refreshGallery);
  document.getElementById('loadfilesbutton').addEventListener('click', refreshGallery);
  document.getElementById('formatstoragebutton').addEventListener('click', formatStorage);

  document.getElementById('updatefirmwarebutton').addEventListener('click', updateFirmware);
  document.getElementById('selectdfubutton').addEventListener('click', selectDfu);

  document.getElementById('qq-link').addEventListener('click', (e) => {
    if (!confirm('本群是此开源固件作者的技术交流群\n如果你购买了成品，请找卖家提供售后！')) e.preventDefault();
  });
}

function checkDebugMode() {
  const link = document.getElementById('debug-toggle');
  const urlParams = new URLSearchParams(window.location.search);
  const debugMode = urlParams.get('debug');

  if (debugMode === 'true') {
    document.body.classList.add('dark-mode');
    link.innerHTML = '正常模式';
    link.setAttribute('href', window.location.pathname);
    addLog("注意：开发模式功能已开启！不懂请不要随意修改，否则后果自负！");
  } else {
    document.body.classList.remove('dark-mode');
    link.innerHTML = '开发模式';
    link.setAttribute('href', window.location.pathname + '?debug=true');
  }
}

function init() {
  textDecoder = null;
  canvas = document.getElementById('canvas');
  ctx = canvas.getContext("2d");

  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  paintManager = new PaintManager(canvas, ctx);
  cropManager = new CropManager(canvas, ctx, paintManager);

  onNotify(handleFileMessage);
  onNotify(handleDeviceMessage);

  paintManager.initPaintTools();
  cropManager.initCropTools();
  initEventHandlers();
  updateButtonStatus();
  checkDebugMode();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}