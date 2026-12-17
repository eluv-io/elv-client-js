/**
 * Methods for accessing and managing access groups
 *
 * @module ElvClient/Files+Parts
 */

const Utils = require("../Utils");

let fs;
if(Utils.Platform() === Utils.PLATFORM_NODE) {
  // Define Response in node
  // eslint-disable-next-line no-global-assign
  globalThis.Response = (require("node-fetch")).Response;
  fs = require("fs");
}

const UrlJoin = require("url-join");

const {
  ValidatePresence,
  ValidateWriteToken,
  ValidatePartHash,
  ValidateParameters
} = require("../Validation");

const JobStatus = Object.freeze({
  STOPPED: "STOPPED",
  FAILED: "FAILED",
  IN_PROGRESS:"IN_PROGRESS",
  COMPLETED: "COMPLETED"
});


/* Files */

/**
 * List the file information about this object
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string=} libraryId - ID of the library
 * @param {string=} objectId - ID of the object
 * @param {string=} path - ID of the object
 * @param {string=} versionHash - Hash of the object version - if not specified, most recent version will be used
 * @param {string=} writeToken - Write token of a draft (incompatible with versionHash)
 */
exports.ListFiles = async function({libraryId, objectId, path = "", versionHash, writeToken}) {
  ValidateParameters({libraryId, objectId, versionHash, writeToken});

  if(versionHash) { objectId = this.utils.DecodeVersionHash(versionHash).objectId; }

  let urlPath = UrlJoin("q", writeToken || versionHash || objectId, "files_list", path);

  return this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, versionHash}),
    method: "GET",
    path: urlPath,
  });
};


/**
 * Upload or resume copy/reference files from S3 to a content object
 *
 * S3 authentication is done by either providing an access key and secret or a presigned URL. The credentials will not be stored (neither in the client nor in the Fabric)
 *
 * NOTE: When providing a presigned URL instead of an access key + secret, the accessKey, secret, region and bucket parameters are not required.
 *
 * Expected format of fileInfo:
 *
    [
      {
        path: string,
        source: string // either a full path e.g. "s3://BUCKET_NAME/path..." or just the path part without "s3://BUCKET_NAME/"
      }
    ]
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the draft
 * @param {string=} region - AWS region to use
 * @param {string=} bucket - AWS bucket to use
 * @param {Array<Object>} fileInfo - List of files to reference/copy
 * @param {string=} accessKey - AWS access key
 * @param {string=} secret - AWS secret
 * @param {string=} signedUrl
 * @param {string} encryption="none" - Encryption for uploaded files (copy only) - cgck | none
 * @param {boolean} copy=false - If true, will copy the data from S3 into the fabric. Otherwise, a reference to the content will be made.
 * @param {boolean} resume=false - If true, will resume the file jobs stopped
 * @param {AbortSignal=} signal - If provided, stops the client from tracking the job when aborted. Since the fabric
 * node has no route to stop an in-progress S3 job, the copy/reference operation itself continues server-side.
 * @param {function=} callback - If specified, will be periodically called with current upload status
 * - Arguments (copy): { done: boolean, uploaded: number, total: number, uploadedFiles: number, totalFiles: number, fileStatus: Object }
 * - Arguments (reference): { done: boolean, uploadedFiles: number, totalFiles: number }
 */
exports.UploadFilesFromS3 = async function({
  libraryId,
  objectId,
  writeToken,
  region,
  bucket,
  fileInfo,
  accessKey,
  secret,
  signedUrl,
  encryption = "none",
  copy = false,
  resume = false,
  signal,
  callback
}) {
  ValidateParameters({ libraryId, objectId });
  ValidateWriteToken(writeToken);

  // Aborting only stops the polling below - there is no route to stop the job, so the node keeps
  // copying from S3
  const CheckAborted = () => {
    if(signal && signal.aborted) {
      throw Utils.AbortError({signal, message: "Upload aborted"});
    }
  };

  const s3prefixRegex = /^s3:\/\/([^/]+)\//i; // for matching and extracting bucket name when full s3:// path is specified
  // if fileInfo source paths start with s3://bucketName/, check against bucket arg passed in, and strip
  for(let i = 0; i < fileInfo.length; i++) {
    const fileSourcePath = fileInfo[i].source;
    const s3prefixMatch = s3prefixRegex.exec(fileSourcePath);
    if(s3prefixMatch) {
      const bucketName = s3prefixMatch[1];
      if(bucketName !== bucket) {
        throw Error("Full S3 file path \"" + fileSourcePath + "\" specified, but does not match provided bucket name '" + bucket + "'");
      }
      // strip prefix
      fileInfo[i].source = fileSourcePath.replace(s3prefixRegex, "");
    }
  }

  this.Log(`${resume ? "Resuming" : (copy ? "Copying" : "Referencing")} files from S3: ${libraryId} ${objectId} ${writeToken}`);

  let encryption_key;
  if(encryption === "cgck") {
    let conk = await this.EncryptionConk({ libraryId, objectId, writeToken });
    conk = { ...conk, secret_key: "" };
    encryption_key = `kp__${this.utils.B58(Buffer.from(JSON.stringify(conk)))}`;
  }

  const cloudCredentials = signedUrl
    ? { signed_url: signedUrl }
    : { access_key_id: accessKey, secret_access_key: secret };

  const remoteAccess = {
    protocol: "s3",
    platform: "aws",
    cloud_credentials: cloudCredentials
  };

  if(bucket) remoteAccess.path = bucket;
  if(region) remoteAccess.storage_endpoint = {region};

  const defaults = {
    encryption_key,
    access: remoteAccess
  };

  const ops = fileInfo.map(info => {
    if(copy) {
      return {
        op: "ingest-copy",
        path: info.path,
        encryption: {
          scheme: encryption === "cgck" ? "cgck" : "none",
        },
        ingest: {
          type: "key",
          path: info.source,
        }
      };
    } else {
      return {
        op: "add-reference",
        path: info.path,
        reference: {
          type: "key",
          path: info.source,
        }
      };
    }
  });

  const trackUploadStatus = async ({ uploadId }) => {
    // eslint-disable-next-line no-constant-condition
    while(true) {
      CheckAborted();
      await new Promise(resolve => setTimeout(resolve, 1000));
      const status = await this.UploadStatus({ libraryId, objectId, writeToken, uploadId });

      if(status.errors && status.errors.length >= 1) {
        throw new Error(status.errors.join("\n"));
      } else if(status.error) {
        this.Log(`S3 file upload failed:\n${JSON.stringify(status, null, 2)}`);
        throw new Error(status.error);
      } else if(status.status.toLowerCase() === "failed") {
        throw new Error("File upload failed");
      }

      let done = false;
      if(copy) {
        done = status.ingest_copy.done;
        if(callback) {
          const progress = status.ingest_copy.progress;

          callback({
            done,
            uploaded: progress.bytes.completed,
            total: progress.bytes.total,
            uploadedFiles: progress.files.completed,
            totalFiles: progress.files.total,
            fileStatus: progress.files.details
          });
        }
      } else {
        done = status.add_reference.done;
        if(callback) {
          const progress = status.add_reference.progress;

          callback({
            done,
            uploadedFiles: progress.completed,
            totalFiles: progress.total,
          });
        }
      }

      if(done) break;
    }
  };

  if(resume) {
    const jobIds = await this.ListFilesJob({ libraryId, objectId, writeToken, encryption });
    const jobsByStatus = jobIds.reduce((acc, job) => {
      acc[job.status] = acc[job.status] || new Map();
      acc[job.status].set(job.id, true);
      return acc;
    }, {});

    const resumeAndTrack = async (jobIds) => {
      const responses = await this.ResumeFileUploadJob({
        libraryId,
        objectId,
        writeToken,
        ops,
        defaults,
        encryption,
        stoppedOrFailedJobIds: jobIds
      });
      await this.utils.LimitedMap(5, responses, async res => {
        this.Log(`Tracking resumed job id: ${res.id}`);
        await trackUploadStatus({ uploadId: res.id });
      });
    };

    for(const status of [JobStatus.STOPPED, JobStatus.FAILED]) {
      if(jobsByStatus[status]){
        await resumeAndTrack([...jobsByStatus[status].keys()]);
      }
    }

    const trackOnlyEntries = Object.entries(jobsByStatus)
      .filter(([status]) => [JobStatus.IN_PROGRESS, JobStatus.COMPLETED].includes(status))
      .flatMap(([status, jobs]) => [...jobs.keys()].map(jobId => ({ status, jobId })));

    await this.utils.LimitedMap(5, trackOnlyEntries, async ({ status, jobId }) => {
      this.Log(`Tracking ${status.toLowerCase()} job id: ${jobId}`);
      await trackUploadStatus({ uploadId: jobId });
    });
  } else {
    const { id: uploadId } = await this.CreateFileUploadJob({ libraryId, objectId, writeToken, ops, defaults });
    await trackUploadStatus({ uploadId });
  }
};

/**
 * Upload files to a content object.
 *
 * Expected format of fileInfo:
 *
   [
     {
       path: string,
       mime_type: string,
       size: number,
       data: File | ArrayBuffer | Buffer | File Descriptor (Node)
     }
   ]
 *
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the draft
 * @param {Array<object>} fileInfo - List of files to upload, including their size, type, and contents
 * @param {string} resume - Resume the upload jobs
 * @param {AbortSignal=} signal - If provided, aborting it stops sending further data and cancels in-flight
 * requests. The write token/draft is untouched, so the upload can be resumed later.
 * @param {string} encryption="none" - Encryption for uploaded files - cgck | none
 * @param {function=} callback - If specified, will be called after each job segment is finished with the current upload progress
 * - Format: {"filename1": {uploaded: number, total: number}, ...}
 */
exports.UploadFiles = async function({libraryId, objectId, writeToken, fileInfo, resume=false, signal, encryption="none", callback}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);
  ValidatePresence("fileInfo", fileInfo);

  const CheckAborted = () => {
    if(signal && signal.aborted) {
      throw Utils.AbortError({signal, message: "Upload aborted"});
    }
  };

  CheckAborted();

  this.Log(`Uploading files: ${libraryId} ${objectId} ${writeToken}`);

  let conk;
  if(encryption === "cgck") {
    conk = await this.EncryptionConk({libraryId, objectId, writeToken, signal});
  }

  // Extract file data into easily accessible hash while removing the data from the fileinfo for upload job creation
  let progress = {};
  let fileDataMap = {};

  let originalFileInfo = fileInfo;
  fileInfo = [];
  for(let i = 0; i < originalFileInfo.length; i++) {
    let entry = { ...originalFileInfo[i], data: undefined };

    entry.path = entry.path.replace(/^\/+/, "");

    if(encryption === "cgck") {
      entry.encryption = {
        scheme: "cgck"
      };
    }

    fileDataMap[entry.path] = originalFileInfo[i].data;

    entry.type = "file";

    progress[entry.path] = {
      uploaded: 0,
      total: entry.size
    };

    fileInfo.push(entry);
  }

  this.Log(fileInfo);

  // On a fresh upload nothing has happened yet, so 0% is accurate. On resume, the real starting
  // point isn't known until job status is fetched below, so skip this to avoid a misleading
  // initial 0% line ahead of the actual (possibly much higher) baseline.
  if(callback && !resume) {
    callback(progress);
  }

  let idJobMap = new Map();
  if(resume) {
    const ids = await this.ListFilesJob({ libraryId, objectId, writeToken, encryption, signal });

    const jobsByStatus = ids.reduce((acc, job) => {
      acc[job.status] = acc[job.status] || [];
      acc[job.status].push(job.id);
      return acc;
    }, {});

    const stoppedJobIds = jobsByStatus.STOPPED || [];
    const failedJobIds = jobsByStatus.FAILED || [];
    const inProgressJobIds = jobsByStatus.IN_PROGRESS || [];

    const resumeJobIds = [...stoppedJobIds, ...failedJobIds, ...inProgressJobIds];
    if(resumeJobIds.length === 0) {
      this.Log("No job Ids to resume");
      return;
    }

    const resumeJobs = async(jobs) => {
      await this.ResumeFileUploadJob({
        libraryId,
        objectId,
        writeToken,
        ops: fileInfo,
        encryption,
        stoppedOrFailedJobIds: jobs,
        signal
      });
    };

    // resume stopped and failed jobs
    for(const jobsToResume of [stoppedJobIds, failedJobIds]){
      if(jobsToResume.length > 0){
        await resumeJobs(jobsToResume);
      }
    }

    // for each uploadId, make a map containing jobIds
    const uploadJobsResults = await this.utils.LimitedMap(5, resumeJobIds, async uploadId => {
      const result = await this.ListFilesUploadJobs({
        libraryId,
        objectId,
        writeToken,
        jobId: uploadId,
        encryption,
        signal
      });
      return result.jobs;
    });
    resumeJobIds.forEach((uploadId, i) => idJobMap.set(uploadId, uploadJobsResults[i]));

  } else {
    const jobResponse = await this.CreateFileUploadJob({
      libraryId,
      objectId,
      writeToken,
      ops: fileInfo,
      encryption,
      signal
    });
    idJobMap.set(jobResponse.id, jobResponse.jobs);
  }

  // How far encryption can get ahead of upload (500 MB)
  const bufferSize = 500 * 1024 * 1024;

  // Process each uploadId and its jobs
  for(const [uploadId, jobs] of idJobMap.entries()) {
    this.Log(`Upload ID: ${uploadId}`);
    this.Log(jobs.length);

    // Each upload ID gets its own counters
    let prepared = 0;
    let uploaded = 0;
    let jobSpecs = [];

    // `${jobId}:${path}` pairs already reflected in progress by the resume baseline scan below,
    // so the normal per-chunk completion credit further down doesn't double-count them
    // It stores the jobId whose remaining bytes = 0
    let alreadyCreditedKeys = new Set();

    if(resume && callback) {
      // Establish the true resume baseline across ALL chunks up front, before showing any
      // progress. Crediting chunks one at a time as PrepareJobs reaches them (sequentially, each
      // with its own round trip) would make an already-mostly-done file look like it's slowly
      // re-climbing from scratch instead of immediately reflecting what's already been received.
      await this.utils.LimitedMap(5, jobs, async jobId => {
        const job = await this.UploadJobStatus({ libraryId, objectId, writeToken, uploadId, jobId });

        for(const fileInfo of job.files) {
          // When encrypted, the top-level rem/skip are sentinel (-1) - the real, already-received
          // byte counts for this chunk are under `encrypted` (same lookup UploadFileData uses)
          const fileStatus = (encryption && encryption !== "none") ? fileInfo.encrypted : fileInfo;
          if(fileStatus.rem === 0) {
            alreadyCreditedKeys.add(`${jobId}:${fileInfo.path}`);
            progress[fileInfo.path] = {
              ...progress[fileInfo.path],
              uploaded: progress[fileInfo.path].uploaded + fileInfo.len
            };
          }
        }
      });

      callback(progress);
    }

    // Insert the data to upload into the job spec, encrypting if necessary
    const PrepareJobs = async () => {
      for(let j = 0; j < jobs.length; j++) {
        CheckAborted();

        while(prepared - uploaded > bufferSize) {
          // Wait for more data to be uploaded
          CheckAborted();
          await new Promise(resolve => setTimeout(resolve, 500));
        }

        // Retrieve job info
        const jobId = jobs[j];
        let job = await this.UploadJobStatus({
          libraryId,
          objectId,
          writeToken,
          uploadId,
          jobId,
          signal
        });

        for(let f = 0; f < job.files.length; f++) {
          const fileInfo = job.files[f];

          let data;
          if(typeof fileDataMap[fileInfo.path] === "number") {
            // File descriptor - Read data from file
            data = Buffer.alloc(fileInfo.len);
            fs.readSync(fileDataMap[fileInfo.path], data, 0, fileInfo.len, fileInfo.off);
          } else {
            // Full data - Slice requested chunk
            data = fileDataMap[fileInfo.path].slice(fileInfo.off, fileInfo.off + fileInfo.len);
          }

          if(encryption === "cgck") {
            data = await this.Crypto.Encrypt(conk, data);
          }

          job.files[f].data = data;

          prepared += fileInfo.len;
        }

        jobSpecs[j] = job;

        // Wait for a bit to let upload start
        await new Promise(resolve => setTimeout(resolve, 50));
      }

    };

    const CheckPrepareError = () => {
      if(prepareError) { throw prepareError; }
    };

    const UploadJob = async (jobId, j) => {
      while(!jobSpecs[j]) {
        // Wait for more jobs to be prepared
        CheckAborted();
        CheckPrepareError();
        await new Promise(resolve => setTimeout(resolve, 500));
      }

      CheckAborted();
      CheckPrepareError();

      const jobSpec = jobSpecs[j];
      const files = jobSpec.files;

      // Upload each item
      for(let f = 0; f < files.length; f++) {
        CheckAborted();

        const fileInfo = files[f];

        let retries = 0;
        let succeeded = false;
        do {
          try {
            await this.UploadFileData({
              libraryId,
              objectId,
              writeToken,
              uploadId,
              jobId,
              filePath: fileInfo.path,
              fileData: fileInfo.data,
              encryption,
              signal
            });

            succeeded = true;
          } catch(error) {
            // Intentional cancellation - propagate immediately, do not retry
            if(error && error.name === "AbortError") {
              throw error;
            }

            this.Log(error, true);

            retries += 1;

            if(retries >= 10) {
              throw error;
            }

            // Wait before retrying, but end the wait early if the upload is cancelled
            await new Promise(resolve => {
              const onAbort = () => {
                clearTimeout(timeout);
                resolve();
              };

              const timeout = setTimeout(() => {
                if(signal) { signal.removeEventListener("abort", onAbort); }
                resolve();
              }, 10 * retries * 1000);

              if(signal) { signal.addEventListener("abort", onAbort, {once: true}); }
            });

            CheckAborted();
          }
        } while(!succeeded && retries < 10);

        delete jobSpecs[j].files[f].data;
        uploaded += fileInfo.len;

        if(callback && !alreadyCreditedKeys.has(`${jobId}:${fileInfo.path}`)) {
          progress[fileInfo.path] = {
            ...progress[fileInfo.path],
            uploaded: progress[fileInfo.path].uploaded + fileInfo.len
          };

          callback(progress);
        }
      }
    };

    // Preparing jobs is done asynchronously - capture any failure so it surfaces through the
    // main upload chain below, instead of rejecting an unawaited promise nobody is watching
    let prepareError = null;
    PrepareJobs().catch(e => { prepareError = e; });

    // Upload the first several chunks in sequence, to determine average upload rate
    const rateTestJobs = Math.min(3, jobs.length);
    let rates = [];
    for(let j = 0; j < rateTestJobs; j++) {
      CheckAborted();
      CheckPrepareError();

      const start = new Date().getTime();
      await UploadJob(jobs[j], j);
      const elapsed = (new Date().getTime() - start) / 1000;
      const size = jobSpecs[j].files.map(file => file.len).reduce((length, total) => length + total, 0);
      rates.push(size / elapsed / (1024 * 1024));
    }

    const averageRate = rates.reduce((mbps, total) => mbps + total, 0) / rateTestJobs;

    // Upload remaining jobs in parallel
    const concurrentUploads = Math.min(5, Math.ceil(averageRate / 2));
    await this.utils.LimitedMap(
      concurrentUploads,
      jobs,
      async (jobId, j) => {
        CheckAborted();
        CheckPrepareError();
        if(j < rateTestJobs) { return; }
        try {
          await UploadJob(jobId, j);
        } catch(err) {
          if(err && err.name === "AbortError") { throw err; }
          throw Error (`Failed upload for job ${jobId}: ${err}`);
        }
      }
    );
  }
};

exports.CreateFileUploadJob = async function({libraryId, objectId, writeToken, ops, defaults={}, encryption="none", signal}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`Creating file upload job: ${libraryId} ${objectId} ${writeToken}`);
  this.Log(ops);

  if(encryption === "cgck") {
    defaults.encryption = { scheme: "cgck" };
  }

  const body = {
    seq: 0,
    seq_complete: true,
    defaults,
    ops
  };

  const path = UrlJoin("q", writeToken, "file_jobs");

  return this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
    method: "POST",
    path: path,
    body,
    allowFailover: false,
    signal
  });
};

exports.ListFilesJob = async function({libraryId, objectId, writeToken, encryption="none", signal}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`List file jobs: ${libraryId} ${objectId} ${writeToken}`);

  const path = UrlJoin( "q", writeToken, "file_jobs");

  return this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
    method: "GET",
    path: path,
    allowFailover: false,
    signal
  });
};

exports.ListFilesUploadJobs = async function({libraryId, objectId, writeToken, jobId, encryption="none", signal}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`List file upload jobs: ${libraryId} ${objectId} ${writeToken}`);

  const path = UrlJoin("qlibs", libraryId, "q", writeToken, "file_jobs", jobId, "uploads");

  return this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
    method: "GET",
    path: path,
    allowFailover: false,
    signal
  });
};

exports.ResumeFileUploadJob = async function({libraryId, objectId, writeToken, ops, defaults={}, encryption="none", stoppedOrFailedJobIds=[], signal}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  if(stoppedOrFailedJobIds.length === 0) {
    this.Log("No stopped/failed jobs found");
    throw new Error("No STOPPED/FAILED jobs found");
  }

  this.Log(`Resuming file upload job: ${libraryId} ${objectId} ${writeToken}`);

  if(encryption === "cgck") {
    defaults.encryption = { scheme: "cgck" };
  }

  const body = {
    seq: 0,
    seq_complete: true,
    clear_resolve: true,
    defaults,
    ops
  };

  // resume and change jobId status from 'STOPPED' to 'IN_PROGRESS'
  const responses = [];
  this.Log(`Stopped or Failed job IDs: ${stoppedOrFailedJobIds.join(",")}`);
  for(const jobId of stoppedOrFailedJobIds) {
    const path = UrlJoin("q", writeToken, "file_jobs" , jobId, "resume");

    let res = await this.HttpClient.RequestJsonBody({
      headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
      method: "PUT",
      path: path,
      body,
      allowFailover: false,
      signal
    });
    responses.push({message: res, id: jobId});
  }
  return responses;
};

exports.UploadStatus = async function({libraryId, objectId, writeToken, uploadId}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  const path = UrlJoin("q", writeToken, "file_jobs", uploadId);
  return this.utils.ResponseToJson(
    this.HttpClient.Request({
      headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true}),
      method: "GET",
      path: path,
      allowFailover: false
    })
  );
};

exports.UploadJobStatus = async function({libraryId, objectId, writeToken, uploadId, jobId, signal}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  const path = UrlJoin("q", writeToken, "file_jobs", uploadId, "uploads", jobId);

  let response = await this.utils.ResponseToJson(
    this.HttpClient.Request({
      headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true}),
      method: "GET",
      path: path,
      allowFailover: false,
      queryParams: { start: 0, limit: 10000 },
      signal
    })
  );

  while(response.next !== response.total && response.next >= 0) {
    const newResponse = await this.utils.ResponseToJson(
      this.HttpClient.Request({
        headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true}),
        method: "GET",
        path: path,
        allowFailover: false,
        queryParams: { start: response.next },
        signal
      })
    );

    response.files = [
      ...response.files,
      ...newResponse.files
    ];
    response.next = newResponse.next;
  }

  return response;
};

exports.UploadFileData = async function({libraryId, objectId, writeToken, encryption, uploadId, jobId, filePath, fileData, signal}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  const jobStatus = await this.UploadJobStatus({libraryId, objectId, writeToken, uploadId, jobId, signal});

  // Find the status of this file
  let fileStatus = jobStatus.files.find(item => item.path === filePath);
  if(encryption && encryption !== "none") {
    fileStatus = fileStatus.encrypted;
  }

  if(fileStatus.rem === 0) {
    // Job is actually done
    return;
  } else if(fileStatus.skip) {
    fileData = fileData.slice(fileStatus.skip);
  }

  let path = UrlJoin("q", writeToken, "file_jobs", uploadId, jobId);

  const response = await this.utils.ResponseToJson(
    this.HttpClient.Request({
      method: "POST",
      path: path,
      body: fileData,
      bodyType: "BINARY",
      headers: {
        "Content-type": "application/octet-stream",
        ...(await this.authClient.AuthorizationHeader({libraryId, objectId, update: true}))
      },
      allowFailover: false,
      allowRetry: false,
      signal
    })
  );

  if(response && response.part && !response.part.hash) {
    // The request succeeded but the server received fewer bytes than the part needed to seal
    // (e.g. a dropped/truncated connection) - part.hash is only populated once finalized, so an
    // empty hash here means this chunk isn't actually done despite the 200. Throw so the caller's
    // retry loop re-reads the job status (updated skip/rem) and resends the missing remainder,
    // instead of the chunk silently being counted as complete.
    throw new Error(`Upload did not finalize part for ${filePath} (job ${jobId})`);
  }

  return response;
};

exports.FinalizeUploadJob = async function({libraryId, objectId, writeToken}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`Finalizing upload job: ${libraryId} ${objectId} ${writeToken}`);

  const path = UrlJoin("q", writeToken, "files");

  await this.HttpClient.Request({
    method: "POST",
    path: path,
    bodyType: "BINARY",
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true}),
    allowFailover: false
  });
};

/**
 * Create the specified directories on the specified object
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the draft
 * @param {Array<string>} filePaths - List of file paths to create
 */
exports.CreateFileDirectories = async function({libraryId, objectId, writeToken, filePaths}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`Creating Directories: ${libraryId} ${objectId} ${writeToken}`);
  this.Log(filePaths);

  const ops = filePaths.map(path => ({op: "add", type: "directory", path}));

  await this.CreateFileUploadJob({libraryId, objectId, writeToken, ops});
};

/**
 * Move or rename the specified list of files/directories
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the draft
 * @param {Array<string>} filePaths - List of file paths to move. Format: ```[ { "path": "original/path", to: "new/path" } ]```
 */
exports.MoveFiles = async function({libraryId, objectId, writeToken, filePaths}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`Moving Files: ${libraryId} ${objectId} ${writeToken}`);
  this.Log(filePaths);

  const ops = filePaths.map(({path, to}) => ({op: "move", copy_move_source_path: path, path: to}));

  await this.CreateFileUploadJob({libraryId, objectId, writeToken, ops});
};

/**
 * Delete the specified list of files/directories
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the draft
 * @param {Array<string>} filePaths - List of file paths to delete
 */
exports.DeleteFiles = async function({libraryId, objectId, writeToken, filePaths}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  this.Log(`Deleting Files: ${libraryId} ${objectId} ${writeToken}`);
  this.Log(filePaths);

  const ops = filePaths.map(path => ({op: "del", path}));

  await this.CreateFileUploadJob({libraryId, objectId, writeToken, ops});
};

/**
 * Download a file from a content object
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Files
 * @namedParams
 * @param {string=} libraryId - ID of the library
 * @param {string=} objectId - ID of the object
 * @param {string=} versionHash - Hash of the object version - if not specified, latest version will be used
 * @param {string=} writeToken - Write token for the draft from which to download the file
 * @param {string} filePath - Path to the file to download
 * @param {string=} format="arrayBuffer" - Format in which to return the data ("blob" | "arraybuffer" | "buffer")
 * @param {boolean=} chunked=false - If specified, file will be downloaded and decrypted in chunks. The
 * specified callback will be invoked on completion of each chunk. This is recommended for large files.
 * @param {number=} chunkSize=1000000 - Size of file chunks to request for download
 * - NOTE: If the file is encrypted, the size of the chunks returned via the callback function will not be affected by this value
 * @param {boolean=} clientSideDecryption=false - If specified, decryption of the file (if necessary) will be done by the client
 * instead of on the fabric node
 * @param {function=} callback - If specified, will be periodically called with current download status - Required if `chunked` is true
 * - Signature: ({bytesFinished, bytesTotal}) => {}
 * - Signature (chunked): ({bytesFinished, bytesTotal, chunk}) => {}
 *
 * @returns {Promise<ArrayBuffer> | undefined} - No return if chunked is specified, file data in the requested format otherwise
 */
exports.DownloadFile = async function({
  libraryId,
  objectId,
  versionHash,
  writeToken,
  filePath,
  format="arrayBuffer",
  chunked=false,
  chunkSize,
  clientSideDecryption=false,
  callback
}) {
  ValidateParameters({libraryId, objectId, versionHash});
  ValidatePresence("filePath", filePath);

  if(versionHash) { objectId = this.utils.DecodeVersionHash(versionHash).objectId; }

  const fileInfo = await this.ContentObjectMetadata({
    libraryId,
    objectId,
    versionHash,
    writeToken,
    metadataSubtree: UrlJoin("files", filePath)
  });

  const encrypted = fileInfo && fileInfo["."].encryption && fileInfo["."].encryption.scheme === "cgck";
  const encryption = encrypted ? "cgck" : undefined;

  const path =
    encrypted && !clientSideDecryption ?
      UrlJoin("q", writeToken || versionHash || objectId, "rep", "files_download", filePath) :
      UrlJoin("q", writeToken || versionHash || objectId, "files", filePath);


  const headers = await this.authClient.AuthorizationHeader({libraryId, objectId, versionHash, encryption, makeAccessRequest: encryption === "cgck"});
  headers.Accept = "*/*";

  // If not owner, indicate re-encryption
  const ownerCapKey = `eluv.caps.iusr${this.utils.AddressToHash(this.signer.address)}`;
  const ownerCap = await this.ContentObjectMetadata({libraryId, objectId, versionHash, metadataSubtree: ownerCapKey});

  if(encrypted && !this.utils.EqualAddress(this.signer.address, await this.ContentObjectOwner({objectId})) && !ownerCap) {
    headers["X-Content-Fabric-Decryption-Mode"] = "reencrypt";
  }

  // If using server side decryption, specify in header
  if(encrypted && !clientSideDecryption) {
    headers["X-Content-Fabric-Decryption-Mode"] = "decrypt";
    // rep/files_download endpoint doesn't currently support Range header
    chunkSize = Number.MAX_SAFE_INTEGER;
  }

  const bytesTotal = fileInfo["."].size;

  if(encrypted && clientSideDecryption) {
    return await this.DownloadEncrypted({
      conk: await this.EncryptionConk({libraryId, objectId, versionHash, download: true}),
      downloadPath: path,
      bytesTotal,
      headers,
      callback,
      format,
      clientSideDecryption,
      chunked
    });
  } else {
    if(!chunkSize) {
      chunkSize = 10000000;
    }

    try {
      return await this.Download({
        downloadPath: path,
        bytesTotal,
        headers,
        callback,
        format,
        chunked,
        chunkSize
      });
    } catch(error) {
      if(encrypted && !clientSideDecryption) {
        // If encrypted download with rep/files_download failed, retry with client side decryption
        return (
          this.DownloadFile({
            ...arguments[0],
            clientSideDecryption: true
          })
        );
      }

      throw error;
    }
  }
};

/* Parts */

/**
 * List content object parts
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string=} libraryId - ID of the library
 * @param {string=} objectId - ID of the object
 * @param {string=} versionHash - Hash of the object version - if not specified, latest version will be used
 *
 * @returns {Promise<Object>} - Response containing list of parts of the object
 */
exports.ContentParts = async function({libraryId, objectId, versionHash}) {
  ValidateParameters({libraryId, objectId, versionHash});

  this.Log(`Retrieving parts: ${libraryId} ${objectId || versionHash}`);

  if(versionHash) { objectId = this.utils.DecodeVersionHash(versionHash).objectId; }

  const path = UrlJoin("q", versionHash || objectId, "parts");

  const response = await this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, versionHash}),
    method: "GET",
    path: path
  });

  return response.parts;
};

/**
 * Get information on a specific part
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string=} libraryId - ID of the library
 * @param {string=} objectId - ID of the object
 * @param {string=} versionHash - Hash of the object version - if not specified, latest version will be used
 * @param {string} partHash - Hash of the part to retrieve
 *
 * @returns {Promise<Object>} - Response containing information about the specified part
 */
exports.ContentPart = async function({libraryId, objectId, versionHash, partHash}) {
  ValidateParameters({libraryId, objectId, versionHash});
  ValidatePartHash(partHash);

  this.Log(`Retrieving part: ${libraryId} ${objectId || versionHash} ${partHash}`);

  if(versionHash) { objectId = this.utils.DecodeVersionHash(versionHash).objectId; }

  let path = UrlJoin("q", versionHash || objectId, "parts", partHash);

  return await this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, versionHash}),
    method: "GET",
    path: path
  });
};

/**
 * Download a part from a content object. The fromByte and range parameters can be used to specify a
 * specific section of the part to download.
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string=} libraryId - ID of the library
 * @param {string=} objectId - ID of the object
 * @param {string=} versionHash - Hash of the object version - if not specified, latest version will be used
 * @param {string=} writeToken - Write token for the draft from which to download the part
 * @param {string} partHash - Hash of the part to download
 * @param {string=} format="arrayBuffer" - Format in which to return the data ("blob" | "arraybuffer" | "buffer)
 * @param {boolean=} chunked=false - If specified, part will be downloaded and decrypted in chunks. The
 * specified callback will be invoked on completion of each chunk. This is recommended for large files,
 * especially if they are encrypted.
 * @param {number=} chunkSize=1000000 - Size of file chunks to request for download
 * - NOTE: If the file is encrypted, the size of the chunks returned via the callback function will not be affected by this value
 * @param {function=} callback - If specified, will be periodically called with current download status - Required if `chunked` is true
 * - Signature: ({bytesFinished, bytesTotal}) => {}
 * - Signature (chunked): ({bytesFinished, bytesTotal, chunk}) => {}
 *
 * @returns {Promise<ArrayBuffer> | undefined} - No return if chunked is specified, part data in the requested format otherwise
 */
exports.DownloadPart = async function({
  libraryId,
  objectId,
  versionHash,
  writeToken,
  partHash,
  format="arrayBuffer",
  chunked=false,
  chunkSize=10000000,
  callback
}) {
  ValidateParameters({libraryId, objectId, versionHash});
  ValidatePartHash(partHash);

  if(versionHash) { objectId = this.utils.DecodeVersionHash(versionHash).objectId; }

  const encrypted = partHash.startsWith("hqpe");
  const encryption = encrypted ? "cgck" : undefined;
  const path = UrlJoin("q", writeToken || versionHash || objectId, "data", partHash);

  let headers = await this.authClient.AuthorizationHeader({libraryId, objectId, versionHash, encryption, makeAccessRequest: true});

  const bytesTotal = (await this.ContentPart({libraryId, objectId, versionHash, partHash})).part.size;

  if(encrypted) {
    // If not owner, indicate re-encryption
    if(!this.utils.EqualAddress(this.signer.address, await this.ContentObjectOwner({objectId}))) {
      headers["X-Content-Fabric-Decryption-Mode"] = "reencrypt";
    }

    return await this.DownloadEncrypted({
      conk: await this.EncryptionConk({libraryId, objectId, download: true}),
      downloadPath: path,
      bytesTotal,
      headers,
      callback,
      format,
      chunked
    });
  } else {
    return await this.Download({
      downloadPath: path,
      bytesTotal,
      headers,
      callback,
      format,
      chunked,
      chunkSize
    });
  }
};

exports.Download = async function({
  downloadPath,
  headers,
  bytesTotal,
  chunked=false,
  chunkSize=2000000,
  callback,
  format="arrayBuffer"
}) {
  if(chunked && !callback) { throw Error("No callback specified for chunked download"); }

  // Non-chunked file is still downloaded in parts, but assembled into a full file by the client
  // instead of being returned in chunks via callback
  let outputChunks;
  if(!chunked) {
    outputChunks = [];
  }

  // Download file in chunks
  let bytesFinished = 0;
  const totalChunks = Math.ceil(bytesTotal / chunkSize);
  for(let i = 0; i < totalChunks; i++) {
    headers["Range"] = `bytes=${bytesFinished}-${bytesFinished + chunkSize - 1}`;
    const response = await this.HttpClient.Request({path: downloadPath, headers, method: "GET"});

    bytesFinished = Math.min(bytesFinished + chunkSize, bytesTotal);

    if(chunked) {
      callback({bytesFinished, bytesTotal, chunk: await this.utils.ResponseToFormat(format, response)});
    } else {
      outputChunks.push(
        Buffer.from(await response.arrayBuffer())
      );

      if(callback) {
        callback({bytesFinished, bytesTotal});
      }
    }
  }

  if(!chunked) {
    return await this.utils.ResponseToFormat(
      format,
      new Response(Buffer.concat(outputChunks))
    );
  }
};

exports.DownloadEncrypted = async function({
  conk,
  downloadPath,
  bytesTotal,
  headers,
  callback,
  format="arrayBuffer",
  chunked=false
}) {
  if(chunked && !callback) { throw Error("No callback specified for chunked download"); }

  // Must align chunk size with encryption block size
  const isReencryption = conk.public_key.startsWith("ktpk");
  const chunkSize = this.Crypto.EncryptedBlockSize(1000000, isReencryption);

  let bytesFinished = 0;
  format = format.toLowerCase();

  let outputChunks = [];

  // Set up decryption stream
  const stream = await this.Crypto.OpenDecryptionStream(conk);
  stream.on("data", async chunk => {
    if(chunked) {
      // Turn buffer into desired format, if necessary
      if(format !== "buffer") {
        const arrayBuffer = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);

        if(format === "arraybuffer") {
          chunk = arrayBuffer;
        } else {
          chunk = await this.utils.ResponseToFormat(
            format,
            new Response(arrayBuffer)
          );
        }
      }

      callback({
        bytesFinished,
        bytesTotal,
        chunk
      });
    } else {
      if(callback) {
        callback({
          bytesFinished,
          bytesTotal
        });
      }

      outputChunks.push(chunk);
    }
  });

  const totalChunks = Math.ceil(bytesTotal / chunkSize);
  for(let i = 0; i < totalChunks; i++) {
    headers["Range"] = `bytes=${bytesFinished}-${bytesFinished + chunkSize - 1}`;
    const response = await this.HttpClient.Request({headers, method: "GET", path: downloadPath});

    bytesFinished = Math.min(bytesFinished + chunkSize, bytesTotal);

    stream.write(new Uint8Array(await response.arrayBuffer()));
  }

  // Wait for decryption to complete
  stream.end();
  await new Promise(resolve =>
    stream.on("finish", () => {
      resolve();
    })
  );

  if(!chunked) {
    return await this.utils.ResponseToFormat(format, new Response(Buffer.concat(outputChunks)));
  }
};

/**
 * Create a part upload draft
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the content object draft
 * @param {string=} encryption=none - Desired encryption scheme. Options: 'none' (default), 'cgck'
 *
 * @returns {Promise<string>} - The part write token for the part draft
 */
exports.CreatePart = async function({libraryId, objectId, writeToken, encryption}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  const path = UrlJoin("q", writeToken, "parts");

  const openResponse = await this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
    method: "POST",
    path,
    bodyType: "BINARY",
    body: "",
    allowFailover: false
  });

  return openResponse.part.write_token;
};

/**
 * Upload data to an open part draft
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the content object draft
 * @param {string} partWriteToken - Write token of the part
 * @param {(ArrayBuffer | Buffer)} chunk - Data to upload
 * @param {string=} encryption=none - Desired encryption scheme. Options: 'none' (default), 'cgck'
 *
 * @returns {Promise<string>} - The part write token for the part draft
 */
exports.UploadPartChunk = async function({libraryId, objectId, writeToken, partWriteToken, chunk, encryption}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  if(encryption && encryption !== "none") {
    const conk = await this.EncryptionConk({libraryId, objectId, writeToken});
    chunk = await this.Crypto.Encrypt(conk, chunk);
  }

  const path = UrlJoin("q", writeToken, "parts");
  await this.utils.ResponseToJson(
    this.HttpClient.Request({
      headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
      method: "POST",
      path: UrlJoin(path, partWriteToken),
      body: chunk,
      bodyType: "BINARY",
      allowFailover: false
    })
  );
};

/**
 * Finalize an open part draft
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the content object draft
 * @param {string} partWriteToken - Write token of the part
 * @param {string=} encryption=none - Desired encryption scheme. Options: 'none' (default), 'cgck'
 *
 * @returns {Promise<object>} - The finalize response for the new part
 */
exports.FinalizePart = async function({libraryId, objectId, writeToken, partWriteToken, encryption}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  const path = UrlJoin("q", writeToken, "parts");
  return await this.HttpClient.RequestJsonBody({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true, encryption}),
    method: "POST",
    path: UrlJoin(path, partWriteToken),
    bodyType: "BINARY",
    body: "",
    allowFailover: false
  });
};

/**
 * Upload part to an object draft
 *
 * Note: If uploading a large file (especially with an HTML file and/or when using the FrameClient) it is
 * recommended to use the CreatePart + UploadPartChunk + FinalizePart flow to upload the file in
 * smaller chunks.
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the content object draft
 * @param {(File | ArrayBuffer | Buffer)} data - Data to upload
 * @param {number=} chunkSize=1000000 (1MB) - Chunk size, in bytes
 * @param {string=} encryption=none - Desired encryption scheme. Options: 'none' (default), 'cgck'
 * @param {function=} callback - If specified, will be periodically called with current upload status
 * - Signature: ({bytesFinished, bytesTotal}) => {}
 *
 * @returns {Promise<Object>} - Response containing information about the uploaded part
 */
exports.UploadPart = async function({libraryId, objectId, writeToken, data, encryption="none", chunkSize=10000000, callback}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);

  const partWriteToken = await this.CreatePart({libraryId, objectId, writeToken, encryption});

  const size = data.length || data.byteLength || data.size;

  if(callback) {
    callback({bytesFinished: 0, bytesTotal: size});
  }

  for(let i = 0; i < size; i += chunkSize) {
    const chunk = data.slice(i, i + chunkSize);
    await this.UploadPartChunk({
      libraryId,
      objectId,
      writeToken,
      partWriteToken,
      chunk,
      encryption
    });

    if(callback) {
      callback({bytesFinished: Math.min(i + chunkSize, size), bytesTotal: size});
    }
  }

  return await this.FinalizePart({libraryId, objectId, writeToken, partWriteToken, encryption});
};

/**
 * Delete the specified part from a content draft
 *
 * @memberof module:ElvClient/Files+Parts
 * @methodGroup Parts
 * @namedParams
 * @param {string} libraryId - ID of the library
 * @param {string} objectId - ID of the object
 * @param {string} writeToken - Write token of the content object draft
 * @param {string} partHash - Hash of the part to delete
 */
exports.DeletePart = async function({libraryId, objectId, writeToken, partHash}) {
  ValidateParameters({libraryId, objectId});
  ValidateWriteToken(writeToken);
  ValidatePartHash(partHash);

  let path = UrlJoin("q", writeToken, "parts", partHash);

  await this.HttpClient.Request({
    headers: await this.authClient.AuthorizationHeader({libraryId, objectId, update: true}),
    method: "DELETE",
    path: path,
    allowFailover: false
  });
};
