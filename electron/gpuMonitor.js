const { execFile } = require('child_process');

/**
 * 静默采集本机 GPU 实时性能指标（无 CMD 黑框）
 */
function queryGpuMetrics() {
  return new Promise((resolve) => {
    const args = [
      '--query-gpu=name,utilization.gpu,utilization.encoder,utilization.decoder,memory.used,memory.total,temperature.gpu,driver_version',
      '--format=csv,noheader,nounits',
    ];

    execFile('nvidia-smi', args, { windowsHide: true, timeout: 2000 }, (err, stdout = '') => {
      if (err || !stdout.trim()) {
        return resolve({
          supported: false,
          name: '通用显卡加速',
          utilization: 0,
          encode: 0,
          decode: 0,
          memoryUsedGB: 0,
          memoryTotalGB: 0,
          temperature: 0,
          driverVersion: '-',
        });
      }

      const line = stdout.trim().split('\n')[0];
      const parts = line.split(',').map((s) => s.trim());

      const memUsedMB = parseFloat(parts[4]) || 0;
      const memTotalMB = parseFloat(parts[5]) || 0;

      resolve({
        supported: true,
        name: parts[0] || 'NVIDIA GPU',
        utilization: parseInt(parts[1], 10) || 0,
        encode: parseInt(parts[2], 10) || 0,
        decode: parseInt(parts[3], 10) || 0,
        memoryUsedGB: Number((memUsedMB / 1024).toFixed(1)),
        memoryTotalGB: Number((memTotalMB / 1024).toFixed(1)),
        temperature: parseInt(parts[6], 10) || 0,
        driverVersion: parts[7] || '-',
      });
    });
  });
}

module.exports = { queryGpuMetrics };
