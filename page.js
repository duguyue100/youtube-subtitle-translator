// MAIN-world bridge: content.js (isolated world) cannot read window.ytcfg directly.
// It asks for the page's YouTube client context, which lets get_panel return the
// transcript panel's track/language menu.
(function () {
  'use strict';

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== 'yst:get-context' || !data.id) return;
    let client = null;
    try {
      const y = window.ytcfg;
      const ctx = y && typeof y.get === 'function' ? y.get('INNERTUBE_CONTEXT') : null;
      if (ctx && ctx.client) {
        const rawCold = y.get('RAW_COLD_CONFIG_GROUP');
        const configInfo = {
          appInstallData: y.get('SERIALIZED_CLIENT_CONFIG_DATA') || (ctx.client.configInfo && ctx.client.configInfo.appInstallData),
          coldConfigData: rawCold && rawCold.configData,
          coldHashData: y.get('SERIALIZED_COLD_HASH_DATA'),
          hotHashData: y.get('SERIALIZED_HOT_HASH_DATA')
        };
        client = Object.assign({}, ctx.client, { configInfo });
      }
    } catch {
      client = null;
    }
    window.postMessage({ type: 'yst:context', id: data.id, client }, '*');
  });
})();
