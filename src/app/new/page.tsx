"use client";

import Layout from "@/components/Layout";
import RequireAuth from "@/components/RequireAuth";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { useDispatch, useSelector } from "react-redux";
import { AppDispatch, RootState } from "@/store";
import { createLink, resetResult } from "@/store/slices/linkSlice";
import api from "@/lib/api/axios";

type LinkResult = {
  id?: string | number;
  image_url?: string;
  short_url?: string;
  short_code?: string;
  alias?: string;
  title?: string;
} | null;

type BatchDraftItem = {
  id: string;
  original_url: string;
  alias: string;
  title: string;
  description: string;
};

type BatchPayloadItem = {
  original_url: string;
  alias?: string;
  title?: string;
  description?: string;
};

type BatchResponseMeta = {
  success: boolean;
  batch_id: string;
  task_id: string;
  status: string;
  websocket_channel: string;
};

type BatchCompletionItem = {
  short_code?: string;
  short_url?: string;
  alias?: string;
  original_url?: string;
  title?: string;
  [key: string]: unknown;
};

type BatchCompletionPayload = {
  type: string;
  entity: string;
  batch_id: string;
  count: number;
  items: BatchCompletionItem[];
};

const MAX_BATCH_ITEMS = 50;

const createEmptyBatchItem = (): BatchDraftItem => {
  const cryptoObj =
    typeof globalThis !== "undefined" && "crypto" in globalThis
      ? (globalThis.crypto as Crypto)
      : undefined;
  const id = cryptoObj?.randomUUID
    ? cryptoObj.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    original_url: "",
    alias: "",
    title: "",
    description: "",
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null;
};

const coerceBatchCompletionPayload = (
  value: unknown,
): BatchCompletionPayload | null => {
  if (!isRecord(value)) return null;
  const record = value as Record<string, unknown>;
  const batchId = typeof record.batch_id === "string" ? record.batch_id : null;
  if (!batchId) return null;
  const typeCandidate =
    (typeof record.type === "string" && record.type) ||
    (typeof record.event === "string" && record.event) ||
    (typeof record.status === "string" && record.status);
  if (!typeCandidate) return null;
  const normalized = typeCandidate.toLowerCase();
  const isCompletion =
    normalized === "batch_completed" ||
    normalized === "completed" ||
    normalized === "batch.complete" ||
    normalized === "batch-completed";
  if (!isCompletion) return null;
  const items = Array.isArray(record.items)
    ? (record.items as BatchCompletionItem[])
    : [];
  const countValue =
    typeof record.count === "number" ? record.count : items.length;
  return {
    type:
      typeof record.type === "string"
        ? (record.type as string)
        : "batch_completed",
    entity:
      typeof record.entity === "string"
        ? (record.entity as string)
        : "shorturl",
    batch_id: batchId,
    count: countValue,
    items,
  };
};

const extractBatchCompletionPayload = (
  message: unknown,
): BatchCompletionPayload | null => {
  const direct = coerceBatchCompletionPayload(message);
  if (direct) return direct;
  if (isRecord(message)) {
    if (message.data) {
      const dataMatch = coerceBatchCompletionPayload(message.data);
      if (dataMatch) return dataMatch;
    }
    if (message.payload) {
      const payloadMatch = coerceBatchCompletionPayload(message.payload);
      if (payloadMatch) return payloadMatch;
    }
  }
  return null;
};

const normalizeWsMessageData = async (
  data: unknown,
): Promise<string | null> => {
  if (typeof data === "string") return data;
  if (data instanceof Blob) return data.text();
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  return null;
};

const getStoredAccessToken = (): string | null => {
  if (typeof window === "undefined") return null;
  return localStorage.getItem("access_token");
};

const parseAxiosError = (err: unknown): string => {
  interface AxiosErrorShape {
    response?: {
      data?: {
        detail?: string;
        message?: string;
      };
    };
    message?: string;
  }
  const error = err as AxiosErrorShape;
  if (error?.response?.data?.detail) return error.response.data.detail;
  if (error?.response?.data?.message)
    return error.response.data.message as string;
  if (error?.message) return error.message;
  return "Unexpected error";
};

const resolveWsBaseUrl = (): string | null => {
  const explicit = process.env.NEXT_PUBLIC_WS_BASE_URL?.trim();
  const fallback =
    process.env.NEXT_PUBLIC_API_BASE_URL?.trim() || "http://localhost:8000";
  const candidate = explicit || fallback;
  try {
    const parsed = new URL(candidate);
    parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    if (!candidate) return null;
    return candidate.replace(/^http/i, "ws").replace(/\/$/, "");
  }
};

export default function NewLinkPage() {
  const dispatch = useDispatch<AppDispatch>();
  const { loading, error, result } = useSelector(
    (state: RootState) => state.link,
  ) as {
    loading: boolean;
    error: string | null;
    result: LinkResult;
  };
  const [preview, setPreview] = useState<string | null>(null);
  const [codeType, setCodeType] = useState<"none" | "qrcode" | "barcode">(
    "none",
  );
  const [form, setForm] = useState({
    original_url: "",
    title: "",
    description: "",
    alias: "",
    owner: "",
    expiration: "",
    category: "",
    tags: "",
  });

  const [autoFilling, setAutoFilling] = useState(false);
  const [creationMode, setCreationMode] = useState<"single" | "batch">(
    "single",
  );
  const [batchItems, setBatchItems] = useState<BatchDraftItem[]>([
    createEmptyBatchItem(),
  ]);
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [batchMeta, setBatchMeta] = useState<BatchResponseMeta | null>(null);
  const [batchCompletion, setBatchCompletion] =
    useState<BatchCompletionPayload | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wsBaseUrl = useMemo(() => resolveWsBaseUrl(), []);
  const isBatchMode = creationMode === "batch";

  const router = useRouter();

  const handleCreateAnother = () => {
    setForm({
      original_url: "",
      title: "",
      description: "",
      alias: "",
      owner: "",
      expiration: "",
      category: "",
      tags: "",
    });
    dispatch(resetResult());
    setPreview(null);
  };

  const handleViewLinks = () => {
    router.push("/links");
  };

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    const { name, value } = e.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const closeBatchSocket = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
  }, []);

  const subscribeToBatchChannel = useCallback(
    (channel: string, batchId: string) => {
      if (typeof window === "undefined" || !channel) return;
      if (!wsBaseUrl) {
        setBatchError(
          "Missing websocket base URL. Set NEXT_PUBLIC_WS_BASE_URL or NEXT_PUBLIC_API_BASE_URL.",
        );
        return;
      }
      const token = getStoredAccessToken();
      if (!token) {
        setBatchError("Missing access token. Please sign in again.");
        return;
      }

      closeBatchSocket();

      const sanitizedChannel = channel.replace(/^\/+/, "");
      const wsUrl = `${wsBaseUrl}/ws/batch/${encodeURIComponent(
        sanitizedChannel,
      )}?token=${encodeURIComponent(token)}`;

      try {
        const socket = new WebSocket(wsUrl);
        wsRef.current = socket;

        socket.onopen = () => {
          console.log("WebSocket connection opened for channel:", channel);
        };

        socket.onmessage = async (event) => {
          try {
            const rawText = await normalizeWsMessageData(event.data);
            if (!rawText) {
              console.warn("Unsupported websocket message payload", event.data);
              return;
            }

            const raw = JSON.parse(rawText);
            
            // Ignore ws_ready messages
            if (raw.type === "ws_ready") {
              console.log("WebSocket ready, channel:", raw.channel);
              return;
            }
            
            // Try to extract batch completion payload
            const completionPayload = extractBatchCompletionPayload(raw);
            if (completionPayload) {
              console.log("Received batch completion payload:", completionPayload);
              
              // Check if batch_id matches
              if (completionPayload.batch_id === batchId) {
                console.log("Batch ID matches, showing completion dialog");
                setBatchCompletion(completionPayload);
                setBatchMeta((prev) =>
                  prev ? { ...prev, status: "completed" } : prev,
                );
                closeBatchSocket();
                return;
              } else {
                console.warn(
                  "Batch ID mismatch. Expected:",
                  batchId,
                  "Received:",
                  completionPayload.batch_id,
                );
              }
            } else {
              console.warn("Received non-completion websocket message:", raw);
            }
          } catch (messageError) {
            console.error(
              "Failed to parse batch websocket payload:",
              messageError,
              "Raw data:",
              event.data,
            );
          }
        };

        socket.onerror = () => {
          setBatchError(
            "Real-time updates unavailable. We could not open the websocket channel.",
          );
          closeBatchSocket();
        };

        socket.onclose = () => {
          wsRef.current = null;
        };
      } catch (socketError) {
        setBatchError(parseAxiosError(socketError));
      }
    },
    [closeBatchSocket, wsBaseUrl],
  );

  const handleBatchItemChange = (
    id: string,
    field: keyof Omit<BatchDraftItem, "id">,
    value: string,
  ) => {
    setBatchItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: value } : item)),
    );
  };

  const handleBatchAddRow = () => {
    if (batchItems.length >= MAX_BATCH_ITEMS) {
      setBatchError(
        `You can only submit up to ${MAX_BATCH_ITEMS} URLs per batch.`,
      );
      return;
    }
    setBatchItems((prev) => [...prev, createEmptyBatchItem()]);
  };

  const handleBatchRemoveRow = (id: string) => {
    setBatchItems((prev) =>
      prev.length === 1 ? prev : prev.filter((item) => item.id !== id),
    );
  };

  const handleBatchReset = () => {
    setBatchItems([createEmptyBatchItem()]);
    setBatchError(null);
    setBatchMeta(null);
    setBatchCompletion(null);
    closeBatchSocket();
  };

  const handleBatchSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBatchError(null);
    setBatchCompletion(null);

    const payloadItems: BatchPayloadItem[] = batchItems
      .map((item) => ({
        original_url: item.original_url.trim(),
        alias: item.alias.trim() || undefined,
        title: item.title.trim() || undefined,
        description: item.description.trim() || undefined,
      }))
      .filter((item) => item.original_url);

    if (!payloadItems.length) {
      setBatchError("Please provide at least one URL.");
      return;
    }

    if (payloadItems.length > MAX_BATCH_ITEMS) {
      setBatchError(`Batch size exceeds ${MAX_BATCH_ITEMS} items.`);
      return;
    }

    setBatchSubmitting(true);
    try {
      const response = await api.post<BatchResponseMeta>("/shorturls/batch", {
        items: payloadItems,
      });
      setBatchMeta(response.data);
      if (response.data.websocket_channel) {
        subscribeToBatchChannel(
          response.data.websocket_channel,
          response.data.batch_id,
        );
      } else {
        setBatchError(
          "Batch created but websocket channel missing. You may need to refresh the dashboard to see final results.",
        );
      }
    } catch (err) {
      setBatchError(parseAxiosError(err));
    } finally {
      setBatchSubmitting(false);
    }
  };

  const fetchMetadata = useCallback(async (url: string) => {
    if (!url) return;
    try {
      setAutoFilling(true);
      // Fetch title/description and maybe other metadata
      const metaResp = await api.get("/metadata/", {
        params: { url },
      });
      const meta = metaResp.data || {};

      setForm((prev) => ({
        ...prev,
        title: prev.title || meta.title || "",
        description: prev.description || meta.description || "",
      }));

      // Fetch preview image via redirect URL
      try {
        const imgResp = await api.get("/metadata/image", {
          params: { url, redirect: true },
        });
        const location =
          imgResp.request?.responseURL || imgResp.headers?.location;
        if (location) {
          setPreview(location);
        }
      } catch {
        // ignore image errors, keep form data
      }
    } catch {
      // ignore metadata errors, user can fill manually
    } finally {
      setAutoFilling(false);
    }
  }, []);

  const handleUrlBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const url = e.target.value.trim();
    if (url) {
      fetchMetadata(url);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    dispatch(resetResult());
    dispatch(
      createLink({
        codeType,
        original_url: form.original_url,
        title: form.title,
        description: form.description,
        alias: codeType === "none" ? form.alias : undefined,
      }),
    );
  };

  useEffect(() => {
    return () => {
      closeBatchSocket();
    };
  }, [closeBatchSocket]);

  useEffect(() => {
    if (isBatchMode) {
      dispatch(resetResult());
    } else {
      setBatchError(null);
      closeBatchSocket();
    }
  }, [isBatchMode, dispatch, closeBatchSocket]);

  useEffect(() => {
    // 创建成功后直接用 image_url 作为预览
    if (result && codeType !== "none" && result.image_url) {
      setPreview(result.image_url);
    }
    // 创建普通链接时清空预览
    if (result && codeType === "none") {
      setPreview(null);
    }
  }, [result, codeType]);

  return (
    <RequireAuth>
      <Layout>
        <main className="p-6 bg-[#f1f1ee]">
          <Card className="bg-[#fafaf8] border border-gray-200 rounded-md p-0">
            <CardContent className="p-6 space-y-6">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                  Creation Mode
                </span>
                <div className="inline-flex rounded-md border border-gray-300 overflow-hidden bg-white">
                  {[
                    { key: "single", label: "Single link" },
                    { key: "batch", label: "Batch (1-50)" },
                  ].map((option, idx) => {
                    const active = creationMode === option.key;
                    return (
                      <button
                        key={option.key}
                        type="button"
                        onClick={() =>
                          setCreationMode(option.key as "single" | "batch")
                        }
                        className={
                          "px-4 py-2 text-sm focus:outline-none transition " +
                          (active
                            ? "bg-black text-white"
                            : "bg-white text-gray-700 hover:bg-gray-100") +
                          (idx === 0 ? " border-r border-gray-300" : "")
                        }
                        aria-pressed={active}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 relative">
                {!isBatchMode ? (
                  <form
                    className="lg:col-span-2 space-y-6 text-sm min-w-0"
                    onSubmit={handleSubmit}
                  >
                    <div>
                      <label className="block font-bold text-gray-700">
                        URL
                      </label>
                      <Input
                        type="url"
                        name="original_url"
                        placeholder="https://example.com/your-link"
                        className="mt-2"
                        value={form.original_url}
                        onChange={handleChange}
                        onBlur={handleUrlBlur}
                        required
                      />
                      {autoFilling && (
                        <p className="mt-1 text-xs text-gray-500">
                          Fetching title, description and preview...
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700">
                        Link Name
                      </label>
                      <Input
                        type="text"
                        name="title"
                        placeholder="Enter link name"
                        className="mt-2"
                        value={form.title}
                        onChange={handleChange}
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700 mb-2">
                        Generate Code
                      </label>
                      <div className="inline-flex rounded-md border border-gray-300 overflow-hidden bg-white">
                        {[
                          { key: "none", label: "None" },
                          { key: "qrcode", label: "QR code" },
                          { key: "barcode", label: "Barcode" },
                        ].map((opt, idx) => {
                          const active =
                            codeType === (opt.key as typeof codeType);
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              onClick={() =>
                                setCodeType(opt.key as typeof codeType)
                              }
                              className={
                                "px-3 py-1.5 text-sm focus:outline-none transition " +
                                (active
                                  ? "bg-black text-white"
                                  : "bg-white text-gray-700 hover:bg-gray-100") +
                                (idx !== 2 ? " border-r border-gray-300" : "")
                              }
                              aria-pressed={active}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                      <p className="text-xs text-gray-500 mt-1">
                        Choose whether to generate a QR code or a barcode for
                        this link.
                      </p>
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700">
                        Alias
                      </label>
                      <Input
                        type="text"
                        name="alias"
                        placeholder="Alias"
                        className="mt-2"
                        value={form.alias}
                        onChange={handleChange}
                        disabled={codeType !== "none"}
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700">
                          Owner Name
                        </label>
                        <Input
                          type="text"
                          name="owner"
                          placeholder="Owner name"
                          className="mt-2"
                          value={form.owner}
                          onChange={handleChange}
                        />
                      </div>
                      <div>
                        <label className="block font-bold text-gray-700">
                          Expiration (days)
                        </label>
                        <Input
                          type="number"
                          name="expiration"
                          placeholder="0"
                          className="mt-2"
                          value={form.expiration}
                          onChange={handleChange}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700">
                        Category
                      </label>
                      <Input
                        type="text"
                        name="category"
                        placeholder="Category"
                        className="mt-2"
                        value={form.category}
                        onChange={handleChange}
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700">
                        Description
                      </label>
                      <textarea
                        rows={3}
                        name="description"
                        placeholder="Enter description"
                        className="w-full rounded-md border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring mt-2"
                        value={form.description}
                        onChange={handleChange}
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700">
                        Tags
                      </label>
                      <Input
                        type="text"
                        name="tags"
                        placeholder="Comma separated tags"
                        className="mt-2"
                        value={form.tags}
                        onChange={handleChange}
                      />
                    </div>
                    {loading && (
                      <div className="text-blue-600">Creating...</div>
                    )}
                    {error && (
                      <div className="text-red-600">Error: {error}</div>
                    )}
                    <div className="flex justify-end gap-3 pt-2">
                      <Button
                        type="submit"
                        className="px-4 py-2 bg-black text-white text-sm rounded-md"
                        disabled={loading}
                      >
                        CREATE
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="px-4 py-2 text-sm rounded-md"
                        onClick={() =>
                          setForm({
                            original_url: "",
                            title: "",
                            description: "",
                            alias: "",
                            owner: "",
                            expiration: "",
                            category: "",
                            tags: "",
                          })
                        }
                      >
                        CANCEL
                      </Button>
                    </div>
                  </form>
                ) : (
                  <form
                    className="lg:col-span-2 space-y-4 text-sm min-w-0"
                    onSubmit={handleBatchSubmit}
                  >
                    <div className="text-xs text-gray-500">
                      Paste up to {MAX_BATCH_ITEMS} URLs. Each row is sent as a
                      ShortenRequest payload.
                    </div>
                    <div className="space-y-4">
                      {batchItems.map((item, index) => (
                        <div
                          key={item.id}
                          className="border border-gray-200 bg-white rounded-md p-4 space-y-3"
                        >
                          <div className="flex items-center justify-between gap-3 text-xs text-gray-500">
                            <span className="font-semibold text-gray-700">
                              URL #{index + 1}
                            </span>
                            {batchItems.length > 1 && (
                              <button
                                type="button"
                                className="text-gray-500 hover:text-red-600"
                                onClick={() => handleBatchRemoveRow(item.id)}
                              >
                                Remove
                              </button>
                            )}
                          </div>
                          <div>
                            <label className="block font-semibold text-gray-700">
                              Original URL
                            </label>
                            <Input
                              type="url"
                              placeholder="https://example.com/story"
                              className="mt-2"
                              value={item.original_url}
                              onChange={(event) =>
                                handleBatchItemChange(
                                  item.id,
                                  "original_url",
                                  event.target.value,
                                )
                              }
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-gray-700">
                              Alias (optional)
                            </label>
                            <Input
                              type="text"
                              placeholder="Custom slug"
                              className="mt-2"
                              value={item.alias}
                              onChange={(event) =>
                                handleBatchItemChange(
                                  item.id,
                                  "alias",
                                  event.target.value,
                                )
                              }
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-gray-700">
                              Title
                            </label>
                            <Input
                              type="text"
                              placeholder="Marketing campaign"
                              className="mt-2"
                              value={item.title}
                              onChange={(event) =>
                                handleBatchItemChange(
                                  item.id,
                                  "title",
                                  event.target.value,
                                )
                              }
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-gray-700">
                              Description (optional)
                            </label>
                            <textarea
                              rows={2}
                              placeholder="Any internal notes"
                              className="w-full rounded-md border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring mt-2"
                              value={item.description}
                              onChange={(event) =>
                                handleBatchItemChange(
                                  item.id,
                                  "description",
                                  event.target.value,
                                )
                              }
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="text-xs text-gray-500">
                        {batchItems.length} / {MAX_BATCH_ITEMS} entries
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={handleBatchAddRow}
                        disabled={batchItems.length >= MAX_BATCH_ITEMS}
                      >
                        Add URL
                      </Button>
                    </div>
                    {batchError && (
                      <div className="text-red-600 text-sm">{batchError}</div>
                    )}
                    {batchSubmitting && (
                      <div className="text-blue-600 text-sm">
                        Submitting batch...
                      </div>
                    )}
                    <div className="flex justify-end gap-3 pt-2">
                      <Button
                        type="submit"
                        className="px-4 py-2 bg-black text-white text-sm rounded-md"
                        disabled={batchSubmitting}
                      >
                        Queue batch
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        className="px-4 py-2 text-sm rounded-md"
                        onClick={handleBatchReset}
                      >
                        Reset
                      </Button>
                    </div>
                  </form>
                )}
                <div className="space-y-6 text-sm min-w-0">
                  {!isBatchMode ? (
                    <>
                      <div className="w-full h-40 bg-gray-100 rounded-md flex items-center justify-center overflow-hidden">
                        {preview && codeType === "none" ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={preview || undefined}
                            alt="Preview"
                            className="w-full h-full object-cover max-h-40"
                          />
                        ) : (
                          <span className="text-gray-500">
                            [ Link Preview Image ]
                          </span>
                        )}
                      </div>
                      <label className="border-2 border-dashed border-gray-300 rounded-md p-6 text-center text-gray-500 cursor-pointer block">
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (!file) return;
                            const url = URL.createObjectURL(file);
                            setPreview(url);
                          }}
                        />
                        Drop your image here, or browse
                        <br />
                        <span className="text-xs">Jpeg, png are allowed</span>
                      </label>
                      {codeType !== "none" && (
                        <div className="w-full h-40 bg-white border border-dashed border-gray-300 rounded-md flex items-center justify-center">
                          <div className="text-center">
                            <div className="text-gray-800 font-semibold mb-1">
                              {codeType === "qrcode" ? "QR Code" : "Barcode"}{" "}
                              Preview
                            </div>
                            {preview ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={preview}
                                alt={
                                  codeType === "qrcode" ? "QR Code" : "Barcode"
                                }
                                className="mx-auto max-h-32 max-w-full"
                              />
                            ) : (
                              <div className="text-xs text-gray-500">
                                Placeholder for generated {codeType}. This will
                                update after creation.
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                      {result && (
                        <Card className="border border-green-200 bg-green-50">
                          <CardContent className="p-3">
                            <div className="flex items-center justify-between gap-4">
                              <div className="min-w-0">
                                <div className="text-sm font-semibold text-green-800 truncate">
                                  {codeType === "none"
                                    ? "Short link created"
                                    : codeType === "qrcode"
                                      ? "QR code created"
                                      : "Barcode created"}
                                </div>
                                {result.title && (
                                  <div className="text-xs text-green-700 mt-1 truncate">
                                    {result.title}
                                  </div>
                                )}
                                <div className="text-xs text-green-700 mt-1 truncate">
                                  {result.short_url ? (
                                    <a
                                      href={result.short_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="underline"
                                    >
                                      {result.short_url}
                                    </a>
                                  ) : result.alias ? (
                                    result.alias
                                  ) : result.short_code ? (
                                    result.short_code
                                  ) : result.id ? (
                                    `ID: ${result.id}`
                                  ) : (
                                    "Created"
                                  )}
                                </div>
                              </div>
                            </div>
                            <div className="mt-3 flex justify-end gap-2">
                              <Button
                                variant="secondary"
                                className="px-3 py-1 text-sm"
                                onClick={handleCreateAnother}
                              >
                                Create another
                              </Button>
                              <Button
                                className="px-3 py-1 text-sm"
                                onClick={handleViewLinks}
                              >
                                View links
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      )}
                    </>
                  ) : (
                    <>
                      <Card className="border border-dashed border-gray-300 bg-white">
                        <CardContent className="p-4 space-y-2">
                          <div className="text-sm font-semibold text-gray-800">
                            Async batch queue
                          </div>
                          <p className="text-xs text-gray-500">
                            Each URL is processed by Celery workers. We will
                            push a `batch_completed` event to the websocket
                            channel when everything finishes.
                          </p>
                          <ul className="text-xs text-gray-500 list-disc list-inside space-y-1">
                            <li>1-{MAX_BATCH_ITEMS} items per submission</li>
                            <li>
                              Alias is optional; short codes auto-generate
                              otherwise
                            </li>
                            <li>
                              Keep this tab open to receive the completion card
                            </li>
                          </ul>
                        </CardContent>
                      </Card>
                      {batchMeta && (
                        <Card className="border border-blue-200 bg-blue-50">
                          <CardContent className="p-4 space-y-2">
                            <div className="flex items-center justify-between gap-4">
                              <div>
                                <div className="text-sm font-semibold text-blue-900">
                                  Batch status: {batchMeta.status}
                                </div>
                                <div className="text-xs text-blue-900 break-all">
                                  ID: {batchMeta.batch_id}
                                </div>
                              </div>
                              <span className="text-xs uppercase tracking-wide text-blue-800">
                                {batchMeta.success ? "ACCEPTED" : "QUEUED"}
                              </span>
                            </div>
                            <div className="text-xs text-blue-900 break-all">
                              Task: {batchMeta.task_id}
                            </div>
                            <div className="text-xs text-blue-900 break-all">
                              Channel: {batchMeta.websocket_channel}
                            </div>
                            <div className="flex justify-end gap-2 pt-2">
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={handleBatchReset}
                              >
                                New batch
                              </Button>
                              <Button size="sm" onClick={handleViewLinks}>
                                View links
                              </Button>
                            </div>
                          </CardContent>
                        </Card>
                      )}
                    </>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>
        </main>
        {batchCompletion && (
          <div className="fixed right-4 top-4 z-50 w-full max-w-sm">
            <Card className="border border-gray-200 bg-white/95 shadow-xl backdrop-blur">
              <CardContent className="p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-sm font-semibold text-gray-900">
                      Batch completed
                    </div>
                    <div className="text-xs text-gray-500">
                      {batchCompletion.count} item(s) ready
                    </div>
                  </div>
                  <button
                    type="button"
                    className="text-xs text-gray-500 hover:text-gray-900"
                    onClick={() => setBatchCompletion(null)}
                  >
                    Dismiss
                  </button>
                </div>
                <div className="text-xs text-gray-500">
                  Batch ID: {batchCompletion.batch_id}
                </div>
                {batchCompletion.items?.length ? (
                  <div className="space-y-2">
                    {batchCompletion.items.slice(0, 3).map((item, index) => (
                      <div
                        key={
                          item.short_code ??
                          item.alias ??
                          `${batchCompletion.batch_id}-${index}`
                        }
                        className="rounded-md border border-gray-200 bg-gray-50 px-2 py-1"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs font-semibold text-gray-800">
                          <span className="truncate">
                            {item.alias ||
                              item.short_code ||
                              `Item ${index + 1}`}
                          </span>
                          {item.short_code && (
                            <span className="text-[10px] text-gray-500">
                              {item.short_code}
                            </span>
                          )}
                        </div>
                        {item.short_url && (
                          <a
                            href={item.short_url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[10px] text-blue-600 underline break-all"
                          >
                            {item.short_url}
                          </a>
                        )}
                      </div>
                    ))}
                    {batchCompletion.items.length > 3 && (
                      <div className="text-[10px] text-gray-500">
                        +{batchCompletion.items.length - 3} more item(s)
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="text-xs text-gray-500">
                    No completion items were provided.
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={handleViewLinks}
                  >
                    View links
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      handleBatchReset();
                      setBatchCompletion(null);
                    }}
                  >
                    New batch
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </Layout>
    </RequireAuth>
  );
}
