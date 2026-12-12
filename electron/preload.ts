import { contextBridge, webUtils } from 'electron';

contextBridge.exposeInMainWorld('whopClipperDesktop', {
  isElectron: true,
  platform: process.platform,
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
});
