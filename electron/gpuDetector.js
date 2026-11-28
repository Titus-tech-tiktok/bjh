const { execFile } = require('child_process');

/**
 * 自动探测本机可用的硬件视频编码器
 * @param {string} ffmpegPath ffmpeg 可执行文件路径（默认全局 'ffmpeg'）
 */
function detectHardwareEncoder(ffmpegPath = 'ffmpeg') {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-hide_banner', '-encoders'], { windowsHide: true, timeout: 5000 }, (err, stdout = '') => {
      if (err) {
        return resolve({
          available: false,
          encoder: 'libx264',
          label: 'CPU 标准编码 (未检测到独立显卡)',
          extraArgs: ['-preset', 'fast', '-crf', '22'],
        });
      }

      const candidates = [
        {
          encoder: 'h264_nvenc',
          label: 'NVIDIA NVENC 硬件加速已就绪',
          extraArgs: ['-preset', 'p4', '-cq', '23', '-b:v', '0'],
        },
        {
          encoder: 'h264_amf',
          label: 'AMD AMF 显卡加速已就绪',
          extraArgs: ['-quality', 'balanced', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '22'],
        },
        {
          encoder: 'h264_qsv',
          label: 'Intel QSV 核显加速已就绪',
          extraArgs: ['-preset', 'faster', '-global_quality', '23'],
        },
        {
          encoder: 'h264_videotoolbox',
          label: 'Apple Silicon 硬件加速已就绪',
          extraArgs: ['-q:v', '65'],
        },
      ];

      for (const item of candidates) {
        if (stdout.includes(item.encoder)) {
          return resolve({
            available: true,
            encoder: item.encoder,
            label: item.label,
            extraArgs: item.extraArgs,
          });
        }
      }

      resolve({
        available: false,
        encoder: 'libx264',
        label: 'CPU 通用编码模式',
        extraArgs: ['-preset', 'fast', '-crf', '22'],
      });
    });
  });
}

module.exports = { detectHardwareEncoder };
