import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('whopClipperDesktop', {
  isElectron: true,
  platform: process.platform,
});
