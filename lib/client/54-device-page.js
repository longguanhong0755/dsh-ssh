// part: 54-device-page -- SettingsSection: the settings-page shell around the panel
    // The settings page and the sidebar panel render the same PanelRoot; only the
    // surface flag differs (B.3 slot table: settings.section -> PanelRoot with
    // surface 'settings'). Keeping this shell separate is what lets 90-apply
    // register the old `SettingsSection` name unchanged.
    function SettingsSection() {
      return h('div', { className: 'sshR-panel-surface' },
        h(PanelRoot, { surface: 'settings' })
      )
    }