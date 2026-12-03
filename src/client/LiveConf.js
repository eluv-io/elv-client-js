/* eslint no-console: 0 */
const R = require("ramda");

const DefaultABRLadder = {
  "video": [
    {
      bit_rate: 14000000,
      codecs: "avc1.640028,mp4a.40.2",
      height: 2160,
      width: 3840
    },
    {
      bit_rate: 9500000,
      codecs: "avc1.640028,mp4a.40.2",
      height: 1080,
      width: 1920
    },
    {
      bit_rate: 4500000,
      codecs: "avc1.640028,mp4a.40.2",
      height: 720,
      width: 1280
    },
    {
      bit_rate: 2000000,
      codecs: "avc1.640028,mp4a.40.2",
      height: 540,
      width: 960
    },
    {
      bit_rate: 900000,
      codecs: "avc1.640028,mp4a.40.2",
      height: 540,
      width: 960
    }
  ],
  "audio": [
    {
      bit_rate: 192000,
      channels: 2,
      codecs: "mp4a.40.2",
    },
    {
      bit_rate: 384000,
      channels: 6,
      codecs: "mp4a.40.2",
    }
  ]
};

/*
 * xc_params that pertain exclusively to video (removed from audio only configuration unless the profile states them)
 */
const VIDEO_ONLY_XC_PARAMS = [
  "bitdepth",
  "crf_str",
  "dcodec",
  "deinterlace",
  "ecodec",
  "enc_height",
  "enc_width",
  "filter_descriptor",
  "force_keyint",
  "level",
  "preset",
  "profile",
  "rc_buffer_size",
  "rc_max_rate",
  "video_bitrate",
  "video_frame_duration_ts",
  "video_seg_duration_ts",
  "video_time_base"
];

const INTERLACED_FIELD_ORDERS = ["tt", "bb", "tb", "bt"];

const LiveconfTemplate = {
  live_recording: {
    fabric_config: {
      ingress_node_api: "",
      ingress_node_id: ""
    },
    playout_config: {
      dvr_enabled: true,
      dvr_max_duration: 14400,
      rebroadcast_start_time_sec_epoch: 0,
      playout_sharding_level: 2,
      vod_enabled: false
    },
    recording_config: {
      recording_params: {
        description: "",
        ladder_specs: [],
        listen: true,
        live_delay_nano: 6000000000,
        max_duration_sec: -1,
        name: "",
        origin_url: "",
        part_ttl: 86400,
        playout_type: "live",
        source_timescale: null,
        reconnect_timeout: 600,
        xc_params: {
          audio_bitrate: 384000,
          audio_index: [
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0
          ],
          audio_seg_duration_ts: null,
          connection_timeout: 600,
          ecodec2: "aac",
          enc_height: null,
          enc_width: null,
          filter_descriptor: "",
          force_keyint: null,
          format: "fmp4-segment",
          listen: true,
          n_audio: 1,
          preset: "faster",
          sample_rate: 48000,
          seg_duration: null,
          skip_decoding: false,
          start_segment_str: "1",
          stream_id: -1,
          sync_audio_to_stream_id: -1,
          video_bitrate: null,
          video_seg_duration_ts: null,
          video_time_base: null,
          video_frame_duration_ts: null,
          xc_type: 3
        }
      }
    }
  }
};

class LiveConf {
  constructor({
    url,
    probeData,
    nodeId,
    nodeUrl,
    includeAVSegDurations,
    overwriteOriginUrl,
    syncAudioToVideo,
    liveRecordingMeta
  }) {
    this.url = url;
    this.probeData = probeData;
    this.nodeId = nodeId;
    this.nodeUrl = nodeUrl;
    this.includeAVSegDurations = includeAVSegDurations;
    this.overwriteOriginUrl = overwriteOriginUrl;
    this.syncAudioToVideo = syncAudioToVideo;
    this.currentLiveRecordingMeta = liveRecordingMeta;
  }

  getFormat() {
    if (this.probeData.format.format_name) {
      return this.probeData.format.format_name;
    }
    const fileNameSplit = this.probeData.format?.filename?.split(":");
    if (fileNameSplit.length > 1) {
      const protoScheme = fileNameSplit[0];
      switch(protoScheme) {
        case "rtmp":
          return "flv";
        case "udp":
        case "rtp":
        case "srt":
          return "mpegts";
        default:
          return "format_unknown";
      }
    }
  }

  getProtocol() {
    const protoScheme = this.url.split(":")[0];
    return protoScheme;
  }

  getStreamDataForCodecType(codecType) {
    let stream = null;
    for(let index = 0; index < this.probeData.streams.length; index++) {
      if(this.probeData.streams[index].codec_type == codecType) {
        stream = this.probeData.streams[index];
      }
    }
    return stream;
  }

  // Return all audio streams found in the probe
  // Used by generateAudioStreamsConfig()
  getAudioStreamsFromProbe({ladderProfile}) {
    const audioStreams = {};
    const audioStreamData = this.probeData.streams.filter((value) => value.codec_type === "audio");

    for(let index = 0; index < audioStreamData.length; index++) {
      const currentStreamIndex = audioStreamData[index].stream_index;
      const currentStreamData = audioStreamData[index];

      const profileAudioForType = ladderProfile?.audio?.find(a => a.channels === currentStreamData.channels);

      audioStreams[currentStreamIndex] = {
        recordingBitrate: profileAudioForType?.bit_rate ?? Math.max(currentStreamData.bit_rate ?? 0, 12800),
        recordingChannels: currentStreamData.channels,
        playoutLabel: `Audio ${index + 1}`
      };
    }

    return audioStreams;
  }

  isInterlaced() {
    return INTERLACED_FIELD_ORDERS.includes(this.getStreamDataForCodecType("video")?.field_order);
  }

  getFrameRate() {
    let videoStream = this.getStreamDataForCodecType("video");
    let frameRate = videoStream.r_frame_rate || videoStream.frame_rate;
    return frameRate.split("/");
  }

  isFrameRateWhole() {
    let frameRate = this.getFrameRate();
    return frameRate[1] == "1";
  }

  getForceKeyint() {
    let frameRate = this.getFrameRate();
    let roundedFrameRate = Math.round(frameRate[0] / frameRate[1]);
    if(roundedFrameRate > 30) {
      return roundedFrameRate;
    } else {
      return roundedFrameRate * 2;
    }
  }

  /*
   * Calculates mez segment durations based on input stream parameters
   *
   * Live input formats have fixed timebase:
   * - MPEG-TS/SRT input stream timebase is 90000
   * - RTMP input stream timebase is 1000 and gets translated to match the frame rate
   *   (eg. 24000 @24fps, 30000 @30fps/29.97fps, 60000 @60fps/59.94fps)
   *
   * This causes frame duration irregularities for certain frame rates.
   * For example RTMP 60fps has frames of durations 16 and 17.  MPEG-TS 59.94fps has frames of
   * durations 1001 and 1002.
   *
   * Live mez segmentation requires that the segment be cut at the specific number of frames, and when
   * the frame durations are irregular we adjust both the video timebase and the video frame duration
   * to make the math possible.  This adjustment is also required for live-to-vod conversion.
   *
   * For example for MPEG-TS 59.94fps, the mez segment timebase needs to be 60000
   * (and resulting frame duration is 1001) and for RTMP 60fps the timebase is set to 60000
   * (resulting frame duration is 1000). For every supported RTMP frame rate, the video timebase is
   * set equal to the source timescale, with a frame duration of 1000 (1001 for the *000/1001
   * fractional rates).
   *
   * @sourceTimescale - adjusted source video stream timescale (eg. MPEGTS 90000; ignored for RTMP,
   *   which derives its own timebase per frame rate in calcSegDurationRtmp)
   * @sampleRate - audio sample rate (commonly 48000 but can be different)
   * @audioCodec - audio codec as a string (eg. "aac")
   * @return - segment encoding parameters
   */
  calcSegDuration({sourceTimescale, sampleRate, audioCodec}) {
    let seg = {};

    switch(this.getFormat()) {
      case "flv":
        seg = this.calcSegDurationRtmp({sourceTimescale, sampleRate, audioCodec});
        break;
      case "mpegts":
        seg = this.calcSegDurationMpegts({sourceTimescale, sampleRate, audioCodec});
        break;
      default:
        throw "protocol not supported - " + this.getFormat();
    }

    const audioSegDuration = seg.audioSegDuration ?? 29.76;
    delete seg.audioSegDuration;
    seg.audio = Math.round(audioSegDuration * (audioCodec == "aac" ? sampleRate : 48000) * 100) / 100;

    return seg;
  }

  /*
  * Calculate output timebase from the encoder (codec) timebase. The videoTimeBase parameter
  * represents the encoder timebase. The format muxer will change it so it is greater than 10000.
  */
  calcOutputTimebase(codecTimebase) {
    let outputTimebase = codecTimebase;
    while(outputTimebase < 10000)
      outputTimebase = outputTimebase * 2;
    return outputTimebase;
  }

  calcSegDurationMpegts({sourceTimescale}) {
    let videoStream = this.getStreamDataForCodecType("video");
    let frameRate = videoStream.frame_rate;

    // PENDING(SS) - calculate frame duration here
    // let frameRateNum = 0;
    let seg = {
      //  videoFrameDurationTs: sourceTimescale / frameRateNum
    };

    switch(frameRate) {
      case "24":
        seg.video = sourceTimescale * 30;
        seg.keyint = 48;
        seg.duration = "30";
        break;
      case "25":
        seg.video = sourceTimescale * 30;
        seg.keyint = 50;
        seg.duration = "30";
        break;
      case "30":
        seg.video = sourceTimescale * 30;
        seg.keyint = 60;
        seg.duration = "30";
        break;
      case "30000/1001":
        //seg.videoFrameDurationTs = 3003;
        seg.video = sourceTimescale * 30.03;
        seg.keyint = 60;
        seg.duration = "30.03";
        break;
      case "48":
        //seg.videoFrameDurationTs = 1875;
        seg.video = sourceTimescale * 30;
        seg.keyint = 96;
        seg.duration = "30";
        break;
      case "50":
        //seg.videoFrameDurationTs = 1800;
        seg.video = Math.round(sourceTimescale * 38.4);
        seg.keyint = 128;
        seg.duration = "38.4";
        seg.audioSegDuration = 38.4;
        break;
      case "60":
        //seg.videoFrameDurationTs = 1500;
        seg.video = sourceTimescale * 30;
        seg.keyint = 120;
        seg.duration = "30";
        break;
      case "60000/1001":
        seg.videoTimeBase = 60000;
        seg.video = seg.videoTimeBase * 30.03;
        seg.keyint = 120;
        seg.duration = "30.03";
        break;
      default:
        throw "unsupported frame rate for MPEGTS - " + frameRate;
    }
    return seg;
  }

  calcSegDurationRtmp() {
    let videoStream = this.getStreamDataForCodecType("video");
    let frameRate = videoStream.frame_rate;
    let seg = {};

    switch(frameRate) {
      case "24":
        seg.videoTimeBase = 24000;
        seg.videoFrameDurationTs = 1000;
        seg.video = seg.videoTimeBase * 30;
        seg.keyint = 48;
        seg.duration = "30";
        break;
      case "25":
        seg.videoTimeBase = 25000;
        seg.videoFrameDurationTs = 1000;
        seg.video = seg.videoTimeBase * 30;
        seg.keyint = 50;
        seg.duration = "30";
        break;
      case "30":
        seg.videoTimeBase = 30000;
        seg.videoFrameDurationTs = 1000;
        seg.video = seg.videoTimeBase * 30;
        seg.keyint = 60;
        seg.duration = "30";
        break;
      case "30000/1001":
        seg.videoTimeBase = 30000;
        seg.videoFrameDurationTs = 1001;
        seg.video = seg.videoTimeBase * 30.03;
        seg.keyint = 60;
        seg.duration = "30.03";
        break;
      case "48":
        seg.videoTimeBase = 48000;
        seg.videoFrameDurationTs = 1000;
        seg.video = seg.videoTimeBase * 30;
        seg.keyint = 96;
        seg.duration = "30";
        break;
      case "50":
        seg.videoTimeBase = 50000;
        seg.videoFrameDurationTs = 1000;
        seg.video = seg.videoTimeBase * 30;
        seg.keyint = 100;
        seg.duration = "30";
        break;
      case "60":
        seg.videoTimeBase = 60000;
        seg.videoFrameDurationTs = 1000;
        seg.video = seg.videoTimeBase * 30;
        seg.keyint = 120;
        seg.duration = "30";
        break;
      case "60000/1001":
        seg.videoTimeBase = 60000;
        seg.videoFrameDurationTs = 1001;
        seg.video = seg.videoTimeBase * 30.03;
        seg.keyint = 120;
        seg.duration = "30.03";
        break;
      default:
        throw "unsupported frame rate for RTMP - " + frameRate;
    }
    return seg;
  }

  syncAudioToStreamIdValue() {
    let sync_id = -1;
    let videoStream = this.getStreamDataForCodecType("video");
    switch(this.getFormat()) {
      case "mpegts":
        sync_id = videoStream.stream_id;
        break;
      case "flv":
        sync_id = videoStream.stream_index;
        break;
    }
    return sync_id;
  }

  /**
   * Map custom live recording profile to the expected config structure
   * @param {Object} customProfile - User's custom recording profile
   * @return {Object} - Mapped config in live_recording format
   */
  MapCustomProfileToLiveConfig({customProfile}) {
    if(!customProfile) return {};

    const CompactDeep = (obj) => {
      if(obj === null || typeof obj !== "object" || Array.isArray(obj)) {
        return obj;
      }

      return R.pipe(
        R.reject(R.isNil),
        R.map(val => typeof val === "object" ? CompactDeep(val) : val)
      )(obj);
    };

    const {recording_config, recording_params, ...rest} = customProfile;

    return CompactDeep({
      live_recording: {
        ...rest,
        recording_config: {
          recording_params: {
            ...recording_params,
            part_ttl: recording_config?.part_ttl,
            reconnect_timeout: recording_config?.reconnect_timeout,
            xc_params: {
              ...(recording_params?.xc_params || {}),
              connection_timeout: recording_config?.connection_timeout,
              copy_mpegts: recording_config?.copy_mpegts,
              input_cfg: recording_config?.input_cfg
            }
          }
        }
      }
    });
  }

  /*
  * Generate audio streams recording configuration based on the optional custom settings.
  * If no custom "audio" section is present, record all the acceptable audio streams found in the probe
  */
  generateAudioStreamsConfig({liveRecordingConfigProfile}) {
    const ladderProfile = liveRecordingConfigProfile?.playout_config?.ladder_specs || DefaultABRLadder;
    const audioSettings = liveRecordingConfigProfile?.recording_stream_config?.audio;

    let audioStreams = {};

    if(audioSettings && Object.keys(audioSettings).length > 0) {
      for(let i = 0; i < Object.keys(audioSettings).length; i ++) {
        const audioIdx = Object.keys(audioSettings)[i];
        const audio = audioSettings[audioIdx];
        const profileAudioForType = ladderProfile?.audio.find(a => a.channels === (audio.channels ?? 2));

        audioStreams[audioIdx] = {
          recordingBitrate: ladderProfile?.audio ? profileAudioForType.bit_rate : audio.recording_bitrate ?? 192000,
          recordingChannels: audio.recording_channels || 2,
          lang: audio.lang,
          isDefault: audio.default
        };
        if(audio.playout) {
          audioStreams[audioIdx].playoutLabel = audio.playout_label || `Audio ${i + 1}`;
        }
      }
    }

    // If no audio streams specified in custom config, set up all the suitable audio streams in the probe
    if(!audioSettings || Object.keys(audioSettings).length === 0) {
      audioStreams = this.getAudioStreamsFromProbe({ladderProfile});
    }

    return audioStreams;
  }

  /*
  * Generate the live recording config as required by QFAB, based on defaults, existing settings and optional custom settings.
  */
  generateLiveConf({customSettings}) {
    // Saved config overrides defaults and is preserved on reconfiguration
    let conf = R.clone(LiveconfTemplate);

    if(this.currentLiveRecordingMeta) {
      conf = R.mergeDeepRight(conf,
        {live_recording: this.currentLiveRecordingMeta});
    }

    if(customSettings.liveRecordingConfigProfile) {
      conf = R.mergeDeepRight(conf,
        this.MapCustomProfileToLiveConfig({
          customProfile: customSettings.liveRecordingConfigProfile
        }));
    }

    const fileName = this.url;
    const audioStreams = this.generateAudioStreamsConfig({liveRecordingConfigProfile: customSettings.liveRecordingConfigProfile});

    // Retrieve one audio stream from the probe to read the sample rate and codec name
    const audioStream = this.getStreamDataForCodecType("audio");
    const sampleRate = parseInt(audioStream.sample_rate);
    const audioCodec = audioStream.codec_name;

    const videoStream = this.getStreamDataForCodecType("video");
    let sourceTimescale;

    // Custom profile values take precedence over computed defaults
    const customRecordingParams = customSettings.liveRecordingConfigProfile?.recording_params;
    const customXcParams = customRecordingParams?.xc_params;

    // A profile that states a ladder is used as-is, including one with no video rungs (audio only)
    // A profile stating no ladder falls back to the default one
    const ladder_specs = customSettings.liveRecordingConfigProfile?.playout_config?.ladder_specs;
    const ladderProfile = ladder_specs ? ladder_specs : DefaultABRLadder;
    const videoLadder = ladderProfile.video || [];

    // Fill in liveconf all formats have in common
    conf.live_recording.fabric_config.ingress_node_api = this.nodeUrl || null;
    conf.live_recording.fabric_config.ingress_node_id = this.nodeId || null;
    conf.live_recording.recording_config.recording_params.description;
    conf.live_recording.recording_config.recording_params.origin_url = fileName;
    conf.live_recording.recording_config.recording_params.description = `Ingest stream ${fileName}`;
    conf.live_recording.recording_config.recording_params.name = `Ingest stream ${fileName}`;
    conf.live_recording.recording_config.recording_params.xc_params.sample_rate = sampleRate;

    // Encoding dimensions default to the source but are overridden by profile values if present
    conf.live_recording.recording_config.recording_params.xc_params.enc_height =
      customXcParams?.enc_height ?? videoStream.height;
    conf.live_recording.recording_config.recording_params.xc_params.enc_width =
      customXcParams?.enc_width ?? videoStream.width;

    for(let i =0; i < Object.keys(audioStreams).length; i ++) {
      conf.live_recording.recording_config.recording_params.xc_params.audio_index[i] = parseInt(Object.keys(audioStreams)[i]);
    }

    // An audio only ladder has no video stream to sync to
    if(this.syncAudioToVideo && videoLadder.length > 0) {
      conf.live_recording.recording_config.recording_params.xc_params.sync_audio_to_stream_id = this.syncAudioToStreamIdValue();
    }

    // Fill in specifics for protocol
    switch(this.getFormat()) {
      case "mpegts":
        sourceTimescale = customRecordingParams?.source_timescale ?? 90000;
        conf.live_recording.recording_config.recording_params.source_timescale = sourceTimescale;
        break;
      case "rtmp":
      case "flv":
        sourceTimescale = customRecordingParams?.source_timescale ?? 16000;
        conf.live_recording.recording_config.recording_params.source_timescale = sourceTimescale;
        break;
      case "hls":
        console.log("HLS detected. Not yet implemented");
        break;
      default:
        console.log("Unsupported media", this.getFormat());
        break;
    }

    switch(this.getProtocol()) {
      case "srt":
        if(!customSettings.liveRecordingConfigProfile?.recording_params?.live_delay_nano) {
          conf.live_recording.recording_config.recording_params.live_delay_nano = 6000000000;
        }
        break;
    }

    const segDurations = this.calcSegDuration({sourceTimescale, sampleRate, audioCodec});

    // Segment conditioning parameters
    conf.live_recording.recording_config.recording_params.xc_params.seg_duration = customXcParams?.seg_duration ?? segDurations.duration;
    conf.live_recording.recording_config.recording_params.xc_params.audio_seg_duration_ts = customXcParams?.audio_seg_duration_ts ?? segDurations.audio;
    conf.live_recording.recording_config.recording_params.xc_params.video_seg_duration_ts =
      customXcParams?.video_seg_duration_ts ?? segDurations.video;
    conf.live_recording.recording_config.recording_params.xc_params.force_keyint = customXcParams?.force_keyint ?? segDurations.keyint;

    // These must be recomputed from scratch on every (re)configuration to avoid stale values
    if(R.isNil(customXcParams?.video_time_base)) {
      if(segDurations.videoTimeBase) {
        conf.live_recording.recording_config.recording_params.xc_params.video_time_base = segDurations.videoTimeBase;

        // Note 'source_timescale' needs to be set to the output timebase and is used by playout
        if(R.isNil(customRecordingParams?.source_timescale)) {
          conf.live_recording.recording_config.recording_params.source_timescale = this.calcOutputTimebase(segDurations.videoTimeBase);
        }
      } else {
        conf.live_recording.recording_config.recording_params.xc_params.video_time_base = null;
      }
    }
    if(R.isNil(customXcParams?.video_frame_duration_ts)) {
      conf.live_recording.recording_config.recording_params.xc_params.video_frame_duration_ts =
        segDurations.videoFrameDurationTs || null;
    }

    if(this.isInterlaced()) {
      conf.live_recording.recording_config.recording_params.xc_params.deinterlace = 1;
    } else {
      delete conf.live_recording.recording_config.recording_params.xc_params.deinterlace;
    }

    // Reset ladder specs (updating existing stream will carry over old specs
    conf.live_recording.recording_config.recording_params.ladder_specs = [];

    // Determine video recording bitrate and ABR ladder
    let topLadderRate = 0;
    for(let i = 0; i < videoLadder.length; i ++) {
      let elem = videoLadder[i];
      if(elem.height > videoStream.height)
        continue;
      if(elem.bit_rate > topLadderRate) {
        topLadderRate = elem.bit_rate;
      }
      elem.media_type = 1;
      elem.stream_name = "video";
      elem.stream_index = 0;
      elem.representation = "videovideo_" + elem.width + "x" + elem.height + "_h264@" + elem.bit_rate;
      conf.live_recording.recording_config.recording_params.ladder_specs.push(elem);
    }
    // Currently the recording bitrate is the top bitrate of the ladder (it will be configurable separately in the future).
    // An audio only ladder has no top rate and is not set.
    if(videoLadder.length > 0) {
      conf.live_recording.recording_config.recording_params.xc_params.video_bitrate = topLadderRate;
    } else {
      // Audio only (reconfiguring a stream to audio only needs to clear video)
      delete conf.live_recording.playout_config?.ladder_specs?.video;

      const xcParams = conf.live_recording.recording_config.recording_params.xc_params;
      VIDEO_ONLY_XC_PARAMS.forEach(key => {
        if(customXcParams && key in customXcParams) return;  // stated by the profile - leave it
        delete xcParams[key];
      });
    }

    // Determine audio recording bitrate and ABR ladder
    let globalAudioBitrate = 0;
    let nAudio = 0;

    for(let i = 0; i < Object.keys(audioStreams).length; i++) {
      let audioLadderSpec = {};
      const audioIndex = Object.keys(audioStreams)[i];
      const audio = audioStreams[audioIndex];

      // Find ladder rung for the specific channel layout (2 or 6 channels)
      for(let j = 0; j < ladderProfile.audio.length; j ++) {
        let elem = ladderProfile.audio[j];
        if(elem.channels == audio.recordingChannels) {
          audioLadderSpec = {...elem};
          break;
        }
      }

      if(Object.keys(audioLadderSpec).length === 0) {
        // If no channels layout match, just use the first element in the ladder
        audioLadderSpec = {...ladderProfile.audio[0]};
      }

      audioLadderSpec.representation = `audioaudio_aac@${audioLadderSpec.bit_rate}`;
      audioLadderSpec.channels = audio.recordingChannels;
      audioLadderSpec.stream_index = parseInt(audioIndex);
      audioLadderSpec.stream_name = `audio_${audioIndex}`;
      audioLadderSpec.stream_label = audio.playoutLabel ? audio.playoutLabel : null;
      audioLadderSpec.media_type = 2;
      audioLadderSpec.lang = audio.lang ?? "";


      if(Object.keys(audioStreams).length === 1 || audio.isDefault) {
        audioLadderSpec.default = true;
      }

      conf.live_recording.recording_config.recording_params.ladder_specs.push(audioLadderSpec);
      if(audio.recordingBitrate > globalAudioBitrate) {
        globalAudioBitrate = audio.recordingBitrate;
      }
      nAudio++;
    }

    // Global recording bitrate for all audio streams
    conf.live_recording.recording_config.recording_params.xc_params.audio_bitrate = globalAudioBitrate;
    conf.live_recording.recording_config.recording_params.xc_params.n_audio = nAudio;

    return conf;
  }
}

exports.LiveConf = LiveConf;
