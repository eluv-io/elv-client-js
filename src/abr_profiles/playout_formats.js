// Definition of every playout format, for building a profile with a chosen set of formats
const PlayoutFormats = {
  "hls-clear": {
    "drm": null,
    "protocol": {
      "type": "ProtoHls"
    }
  },
  "dash-clear": {
    "drm": null,
    "protocol": {
      "min_buffer_length": 2,
      "type": "ProtoDash"
    }
  },
  "hls-aes128": {
    "drm": {
      "enc_scheme_name": "aes-128",
      "type": "DrmAes128"
    },
    "protocol": {
      "type": "ProtoHls"
    }
  },
  "hls-sample-aes": {
    "drm": {
      "enc_scheme_name": "cbcs",
      "type": "DrmSampleAes"
    },
    "protocol": {
      "type": "ProtoHls"
    }
  },
  "hls-fairplay": {
    "drm": {
      "enc_scheme_name": "cbcs",
      "license_servers": [],
      "type": "DrmFairplay"
    },
    "protocol": {
      "type": "ProtoHls"
    }
  },
  "hls-widevine-cenc": {
    "drm": {
      "enc_scheme_name": "cenc",
      "type": "DrmWidevine"
    },
    "protocol": {
      "type": "ProtoHls"
    }
  },
  "hls-playready-cenc": {
    "drm": {
      "enc_scheme_name": "cenc",
      "type": "DrmPlayReady"
    },
    "protocol": {
      "type": "ProtoHls"
    }
  },
  "dash-widevine": {
    "drm": {
      "content_id": "",
      "enc_scheme_name": "cenc",
      "license_servers": [],
      "type": "DrmWidevine"
    },
    "protocol": {
      "min_buffer_length": 2,
      "type": "ProtoDash"
    }
  }
};

module.exports = PlayoutFormats;
