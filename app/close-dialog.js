'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('closeDialog', {
  submit: (result) => ipcRenderer.send('close-dialog:result', result),
})
