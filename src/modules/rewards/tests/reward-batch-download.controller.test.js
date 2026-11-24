jest.mock("../rewards.service", () => ({}));
jest.mock("../reward-batch-download.service", () => ({
  createRewardBatchArchive: jest.fn(),
  getRewardBatchArchive: jest.fn(),
  isRewardBatchArchiveAvailable: jest.fn().mockResolvedValue(true),
}));
jest.mock("../reward-batch-download.queue", () => ({
  getRewardBatchDownloadQueue: jest.fn(),
  hasConfiguredSharedQueue: jest.fn(),
  getRewardBatchDownloadJob: jest.fn(),
  startInlineRewardBatchDownload: jest.fn(),
  cancelRewardBatchDownload: jest.fn(),
}));

const controller = require("../rewards.controller");
const archiveService = require("../reward-batch-download.service");
const downloadQueue = require("../reward-batch-download.queue");

const response = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

describe("reward batch download controller", () => {
  beforeEach(() => jest.clearAllMocks());

  it("starts inline generation with pollable progress when the queue is unavailable", async () => {
    downloadQueue.getRewardBatchDownloadQueue.mockReturnValue(null);
    downloadQueue.hasConfiguredSharedQueue.mockReturnValue(false);
    downloadQueue.startInlineRewardBatchDownload.mockReturnValue("inline-job");
    const res = response();

    await controller.createRewardBatchDownload(
      {
        params: { batchId: "64c76dce4b8e9ca5ce208c61" },
        protocol: "https",
        get: (header) => (header === "host" ? "api.hydacon.test" : undefined),
      },
      res,
    );

    expect(downloadQueue.startInlineRewardBatchDownload).toHaveBeenCalledWith(
      "64c76dce4b8e9ca5ce208c61",
      null,
      "jpeg",
    );
    expect(res.json).toHaveBeenCalledWith({
      status: "success",
      data: { data: { status: "processing", jobId: "inline-job" } },
    });
  });

  it("returns a retryable error instead of creating a local job during a shared Redis outage", async () => {
    downloadQueue.getRewardBatchDownloadQueue.mockReturnValue(null);
    downloadQueue.hasConfiguredSharedQueue.mockReturnValue(true);

    await expect(
      controller.createRewardBatchDownload(
        { params: { batchId: "64c76dce4b8e9ca5ce208c61" } },
        response(),
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(downloadQueue.startInlineRewardBatchDownload).not.toHaveBeenCalled();
  });

  it("explains when a ZIP job was lost or expired and must be restarted", async () => {
    downloadQueue.hasConfiguredSharedQueue.mockReturnValue(false);
    downloadQueue.getRewardBatchDownloadJob.mockResolvedValue(null);

    await expect(
      controller.rewardBatchDownloadStatus(
        { params: { jobId: "missing-job" } },
        response(),
      ),
    ).rejects.toMatchObject({
      statusCode: 410,
      message: expect.stringContaining("Please start the download again"),
    });
  });

  it("includes the requested job ID in every status response", async () => {
    downloadQueue.hasConfiguredSharedQueue.mockReturnValue(false);
    downloadQueue.getRewardBatchDownloadJob.mockResolvedValue({
      state: "active",
      progress: { phase: "generating", percent: 12 },
    });
    const res = response();

    await controller.rewardBatchDownloadStatus(
      {
        params: { jobId: "zip-job-123" },
        protocol: "http",
        get: () => "localhost",
      },
      res,
    );

    expect(res.json).toHaveBeenCalledWith({
      status: "success",
      data: {
        data: {
          status: "processing",
          jobId: "zip-job-123",
          progress: { phase: "generating", percent: 12 },
        },
      },
    });
  });

  it("queues generation when BullMQ and Redis are available", async () => {
    const add = jest.fn().mockResolvedValue({ id: "job-123" });
    downloadQueue.getRewardBatchDownloadQueue.mockReturnValue({
      add,
      getJob: jest.fn().mockResolvedValue(null),
    });
    const res = response();

    await controller.createRewardBatchDownload(
      { params: { batchId: "64c76dce4b8e9ca5ce208c61" } },
      res,
    );

    expect(add).toHaveBeenCalledWith(
      "generate-reward-batch-zip",
      {
        batchId: "64c76dce4b8e9ca5ce208c61",
        rewardIds: null,
        exportAs: "jpeg",
      },
      expect.objectContaining({
        attempts: 2,
        jobId: expect.stringMatching(/^batchzip-[0-9a-f-]{36}$/),
      }),
    );
    expect(archiveService.createRewardBatchArchive).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      status: "success",
      data: { data: { status: "processing", jobId: "job-123" } },
    });
  });

  it("creates distinct job IDs for identical requests from different devices", async () => {
    const add = jest.fn().mockImplementation(async (_name, _data, options) => ({
      id: options.jobId,
    }));
    downloadQueue.getRewardBatchDownloadQueue.mockReturnValue({ add });
    const request = {
      params: { batchId: "64c76dce4b8e9ca5ce208c61" },
      body: {
        rewardIds: ["64c76dce4b8e9ca5ce208c62", "64c76dce4b8e9ca5ce208c63"],
      },
    };
    const firstResponse = response();
    const secondResponse = response();

    await controller.createRewardBatchDownload(request, firstResponse);
    await controller.createRewardBatchDownload(
      request,
      secondResponse,
    );

    expect(add).toHaveBeenCalledTimes(2);
    const firstJobId = add.mock.calls[0][2].jobId;
    const secondJobId = add.mock.calls[1][2].jobId;
    expect(firstJobId).toMatch(/^batchzip-[0-9a-f-]{36}$/);
    expect(secondJobId).toMatch(/^batchzip-[0-9a-f-]{36}$/);
    expect(secondJobId).not.toBe(firstJobId);
    expect(firstResponse.json).toHaveBeenCalledWith({
      status: "success",
      data: { data: { status: "processing", jobId: firstJobId } },
    });
    expect(secondResponse.json).toHaveBeenCalledWith({
      status: "success",
      data: { data: { status: "processing", jobId: secondJobId } },
    });
  });

  it("cancels only the job ID supplied by that device", async () => {
    downloadQueue.getRewardBatchDownloadQueue.mockReturnValue({});
    downloadQueue.hasConfiguredSharedQueue.mockReturnValue(false);
    downloadQueue.cancelRewardBatchDownload.mockResolvedValue({
      state: "cancelled",
    });
    const res = response();

    await controller.cancelRewardBatchDownload(
      { params: { jobId: "batchzip-device-one" } },
      res,
    );

    expect(downloadQueue.cancelRewardBatchDownload).toHaveBeenCalledWith(
      "batchzip-device-one",
    );
    expect(res.json).toHaveBeenCalledWith({
      status: "success",
      data: { data: { status: "cancelled", jobId: "batchzip-device-one" } },
    });
  });
});
