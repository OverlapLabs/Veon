import { ProjectSettings } from './ProjectSettings';
import { projectAccess, projectRoles, projectStatuses, localDay } from '../utils/projectAccess';
import { projectQueue } from '../utils/projectQueue';
import { NextActions, WorkQueue } from './ProjectQueue';
import { DecisionProgress } from './DecisionProgress';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  FileDiff,
  Flag,
  FolderKanban,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Unlink,
} from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  CreateWorkItemRequest,
  DecisionRecord,
  Project,
  ProjectSnapshot,
  RoomLinkReview,
  RoomSnapshotPayload,
  RoomSummary,
  RoomUnlinkReview,
  UpdateWorkItemRequest,
} from '../types/protocol';
import { progressPercent, workItemProgress, type ProgressCounts } from '../utils/workItemProgress';
import { RoadmapPatchModal } from './RoadmapPatchModal';
import { WORK_ITEM_STATUS_LABEL } from '../utils/workItemStatus';
import { WorkItemCard } from './WorkItemCard';
import { useRoomLinkReview } from './RoomLinkDialog';
import { roomUnlinkReview } from '../utils/roomLinkReview';
import { resolveTaskRoom } from '../utils/taskRoom';
import {
  hasNewWorkEvidence, type WorkEvidenceDraft, type WorkEvidenceRequest, type WorkEvidenceResult,
} from '../utils/workItemVerification';

const views = { overview: '概览', roadmap: '路线图', work: '工单', decisions: '决策', rooms: '群聊' };
type View = keyof typeof views;

function connectionError(error: unknown) {
  return /failed to fetch|networkerror|load failed|request failed:|failed to read server response|HTTP 5\d\d/i.test(String(error));
}

function linkError(error: unknown) {
  return connectionError(error) ? '请检查连接，刷新后重试。' : error instanceof Error ? error.message : String(error);
}

interface ProjectsViewProps {
  currentUserId: string;
  projects: Project[];
  projectsLoading: boolean;
  projectsLoaded: boolean;
  projectSnapshots: Record<string, ProjectSnapshot>;
  rooms: RoomSummary[];
  roomSnapshots?: Record<string, RoomSnapshotPayload>;
  selectedProjectId: string | null;
  onSelectProjectId: (projectId: string | null) => void;
  onRefreshProjects: () => Promise<Project[]>;
  onProjectCreated: (project: Project) => void;
  onProjectSnapshot: (snapshot: ProjectSnapshot) => ProjectSnapshot;
  onEvictProjectSnapshot: (projectId: string) => void;
  onRoomSnapshot: (snapshot: RoomSnapshotPayload) => void;
  onRefreshRooms: () => Promise<RoomSummary[]>;
  onLinkProjectRoom: (projectId: string, roomId: string, expected: RoomLinkReview) => Promise<RoomSnapshotPayload>;
  onUnlinkProjectRoom: (projectId: string, roomId: string, expected: RoomUnlinkReview) => Promise<RoomSnapshotPayload>;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onOpenRoom: (roomId: string, initial?: RoomSnapshotPayload) => void;
}

export function ProjectsView({
  currentUserId,
  projects,
  projectsLoading,
  projectsLoaded,
  projectSnapshots,
  rooms,
  roomSnapshots,
  selectedProjectId,
  onSelectProjectId,
  onRefreshProjects,
  onProjectCreated,
  onProjectSnapshot,
  onEvictProjectSnapshot,
  onRoomSnapshot,
  onRefreshRooms,
  onLinkProjectRoom,
  onUnlinkProjectRoom,
  onToast,
  onOpenRoom,
}: ProjectsViewProps) {
  const snapshot = selectedProjectId ? (projectSnapshots[selectedProjectId] ?? null) : null;
  const lastFetchedProjectRef = useRef<string | null>(null);
  const [settings, setSettings] = useState(false);
  const access = projectAccess(snapshot?.project, currentUserId);
  const ownerName = snapshot?.project.members?.find((m) => m.role === 'owner')?.display_name;
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [repository, setRepository] = useState('');
  const [projectError, setProjectError] = useState<string | null>(null);

  const [milestoneTitle, setMilestoneTitle] = useState('');
  const [milestoneOutcome, setMilestoneOutcome] = useState('');
  const [milestoneError, setMilestoneError] = useState<{
    field: 'title' | 'outcome';
    message: string;
  } | null>(null);

  const [workItemTitle, setWorkItemTitle] = useState('');
  const [workItemOutcome, setWorkItemOutcome] = useState('');
  const [workItemOwner, setWorkItemOwner] = useState('');
  const [workItemDue, setWorkItemDue] = useState('');
  const [workItemMilestoneId, setWorkItemMilestoneId] = useState('');
  const [workItemError, setWorkItemError] = useState<{
    field: 'title' | 'outcome';
    message: string;
  } | null>(null);

  const [editingWorkItemId, setEditingWorkItemId] = useState<string | null>(null);
  const [selectedRoomToLink, setSelectedRoomToLink] = useState('');
  const [linkingRoom, setLinkingRoom] = useState(false);
  const [activeView, setActiveView] = useState<View>('overview');
  const [openedId, setOpenedId] = useState<string | null>(null);
  const main = useRef<HTMLElement | null>(null);
  const { project: progress, milestones: workItemsByMilestone, accepted } = useMemo(
    () => workItemProgress(snapshot?.work_items ?? []),
    [snapshot?.work_items],
  );

  const today = localDay();
  const queue = useMemo(() => snapshot ? projectQueue(snapshot, today, accepted) : [], [snapshot, today, accepted]);
  const opened = queue.find((entry) => entry.item.id === openedId);
  function showView(view: View, itemId: string | null = null) {
    setSettings(false);
    setActiveView(view);
    setOpenedId(itemId);
    setEditingWorkItemId(null);
    setCreateForm(null);
    setConfirmRollback(null);
    if (main.current) main.current.scrollTop = 0;
  }
  const [showProjectForm, setShowProjectForm] = useState(false);
  const [createForm, setCreateForm] = useState<'milestone' | 'work' | null>(null);
  // A visit ends even when the next selection eventually comes back to the same project.
  const visit = useMemo(() => ({ active: false, list: 0, detail: 0, screen: 0 }), [selectedProjectId]);
  useLayoutEffect(() => {
    visit.active = true;
    setSnapshotLoading(false);
    return () => { visit.active = false; visit.list++; visit.detail++; };
  }, [visit]);
  useLayoutEffect(() => { visit.screen++; }, [visit, openedId, settings, editingWorkItemId]);
  const [saving, setSaving] = useState(false);
  const [pendingRooms, setPendingRooms] = useState<string[]>([]);
  function markRoomPending(id: string, pending: boolean) {
    setPendingRooms((ids) => pending ? [...ids, id] : ids.filter((item) => item !== id));
    // The request may have committed after leaving the project. Only reload the current account's list.
    if (!pending && !visit.active) void onRefreshRooms().catch(() => undefined);
  }
  const [patchReview, setPatchReview] = useState<{
    decision: DecisionRecord;
    workItemId?: string;
    localAgentId?: string | null;
    contractOnly?: boolean;
  } | null>(null);
  const [loadingPatchDecisionId, setLoadingPatchDecisionId] = useState<string | null>(null);

  const openDecisionPatchReview = async (dec: DecisionRecord, workItemId?: string) => {
    const isRoomMember = rooms.some((r) => r.id === dec.room_id);
    if (!isRoomMember) {
      setPatchReview({
        decision: dec,
        workItemId,
        localAgentId: null,
        contractOnly: dec.agent_actions.length === 0,
      });
      return;
    }

    const pickLocalAgent = (roomSnap?: RoomSnapshotPayload) =>
      roomSnap?.participants.find(
        (p) =>
          p.kind === 'agent' &&
          p.status !== 'detached' &&
          p.owner_user_id === currentUserId,
      )?.id ?? null;

    const cachedRoom = roomSnapshots?.[dec.room_id];
    const cachedDecision = cachedRoom?.decisions.find((item) => item.id === dec.id);
    if (cachedDecision && cachedDecision.draft_revision >= dec.draft_revision) {
      setPatchReview({
        decision: cachedDecision,
        workItemId,
        localAgentId: pickLocalAgent(cachedRoom),
        contractOnly: false,
      });
      return;
    }

    setLoadingPatchDecisionId(dec.id);
    try {
      const freshRoom = await veonClient.getRoomSnapshot(dec.room_id, { limit: 0 });
      const fullDecision = freshRoom.decisions.find((item) => item.id === dec.id) ?? dec;
      setPatchReview({
        decision: fullDecision,
        workItemId,
        localAgentId: pickLocalAgent(freshRoom),
        contractOnly: false,
      });
    } catch {
      setPatchReview({
        decision: dec,
        workItemId,
        localAgentId: null,
        contractOnly: dec.agent_actions.length === 0,
      });
    } finally {
      setLoadingPatchDecisionId(null);
    }
  };
  const [confirmRollback, setConfirmRollback] = useState<string | null>(null);
  const latestPatch = snapshot?.patches.filter((p) => !p.rolled_back_at).at(-1);
  const [rollingBackPatchId, setRollingBackPatchId] = useState<string | null>(null);

  const projectNameInputRef = useRef<HTMLInputElement | null>(null);
  const milestoneTitleInputRef = useRef<HTMLInputElement | null>(null);
  const milestoneOutcomeInputRef = useRef<HTMLInputElement | null>(null);
  const workItemTitleInputRef = useRef<HTMLInputElement | null>(null);
  const workItemOutcomeInputRef = useRef<HTMLInputElement | null>(null);

  const isListLoading = projectsLoading || !projectsLoaded;

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const project of projects) {
      map[project.id] = project.name;
    }
    return map;
  }, [projects]);

  function acceptChange(next: ProjectSnapshot) {
    if (!visit.active || next.project.id !== selectedProjectId) return false;
    // In-flight GETs may have observed the project before this successful write.
    visit.detail++;
    visit.list++;
    setSnapshotLoading(false);
    onProjectSnapshot(next);
    return true;
  }

  const loadSnapshot = async (projectId: string | null) => {
    if (!visit.active || projectId !== selectedProjectId) return;
    const request = ++visit.detail;
    if (!projectId) {
      setSnapshotLoading(false);
      return;
    }
    lastFetchedProjectRef.current = projectId;
    setSnapshotLoading(true);
    try {
      const result = await veonClient.getProject(projectId);
      if (request === visit.detail && result.snapshot.project.id === projectId) {
        return onProjectSnapshot(result.snapshot);
      }
    } catch (err) {
      if (request !== visit.detail) return;
      if (projectSnapshots[projectId] && connectionError(err)) {
        onToast('error', '刷新失败，已保留当前内容。请检查连接后重试。');
      } else {
        onEvictProjectSnapshot(projectId);
        onToast('error', `加载项目详情失败：${String(err)}`);
      }
    } finally {
      if (request === visit.detail) setSnapshotLoading(false);
    }
  };

  const loadProjects = async () => {
    const request = ++visit.list;
    try {
      const list = await onRefreshProjects();
      if (request !== visit.list || !visit.active) return;
      const nextId =
        selectedProjectId && list.some((project) => project.id === selectedProjectId)
          ? selectedProjectId
          : list[0]?.id ?? null;
      if (selectedProjectId === nextId) await loadSnapshot(nextId);
      else onSelectProjectId(nextId);
    } catch (err) {
      if (request === visit.list) onToast('error', `加载项目失败：${String(err)}`);
    }
  };

  useEffect(() => {
    void loadProjects();
    // Refresh projects once when entering the Projects workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selectedProjectId) {
      lastFetchedProjectRef.current = null;
      if (projects.length > 0 && projectsLoaded) {
        onSelectProjectId(projects[0].id);
      }
      return;
    }
    if (lastFetchedProjectRef.current !== selectedProjectId) {
      void loadSnapshot(selectedProjectId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProjectId, projectsLoaded]);

  useEffect(() => {
    showView('overview');
    setPatchReview(null);
    setSelectedRoomToLink('');
    setCreateForm(null);
    setMilestoneTitle('');
    setMilestoneOutcome('');
    setMilestoneError(null);
    setWorkItemTitle('');
    setWorkItemOutcome('');
    setWorkItemMilestoneId('');
    setWorkItemOwner('');
    setWorkItemDue('');
    setWorkItemError(null);
  }, [selectedProjectId]);

  const refreshSnapshot = async (projectId = selectedProjectId) => {
    if (!projectId) return;
    return loadSnapshot(projectId);
  };

  function refreshLinks() {
    void refreshSnapshot();
    void onRefreshRooms().catch(() => onToast('error', '群聊列表刷新失败，请重试。'));
  }
  const link = useRoomLinkReview(selectedProjectId, refreshLinks);

  const workItemById = useMemo(() => {
    const map: Record<string, string> = {};
    if (!snapshot) return map;
    for (const item of snapshot.work_items) {
      map[item.id] = item.title;
    }
    return map;
  }, [snapshot]);

  const linkedRooms = useMemo(() => {
    if (!snapshot) return [] as RoomSummary[];
    return rooms.filter((room) => room.project_id === snapshot.project.id);
  }, [rooms, snapshot]);

  const linkableRooms = useMemo(() => {
    if (!snapshot) return [] as RoomSummary[];
    return rooms.filter((room) => !room.project_id || (room.project_id !== snapshot.project.id &&
      projectAccess(projects.find((p) => p.id === room.project_id), currentUserId).manage));
  }, [rooms, snapshot, projects, currentUserId]);

  const createProject = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (!projectName.trim()) {
      setProjectError('请填写项目名称（必填）。');
      projectNameInputRef.current?.focus();
      return;
    }
    setProjectError(null);
    setSaving(true);
    try {
      const result = await veonClient.createProject({
        name: projectName.trim(),
        ...(repository.trim() ? { repository: repository.trim() } : {}),
      });
      if (!visit.active) return;
      setShowProjectForm(false);
      setProjectName('');
      setRepository('');
      onProjectSnapshot(result.snapshot);
      onProjectCreated(result.snapshot.project);
      onSelectProjectId(result.snapshot.project.id);
      onToast('success', '项目已创建');
    } catch (err) {
      onToast('error', `创建项目失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const createMilestone = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || saving) return;
    if (!milestoneTitle.trim()) {
      setMilestoneError({ field: 'title', message: '请填写里程碑标题（必填）。' });
      milestoneTitleInputRef.current?.focus();
      return;
    }
    if (!milestoneOutcome.trim()) {
      setMilestoneError({
        field: 'outcome',
        message: '目标结果为必填项，请填写该里程碑的预期结果后再添加。',
      });
      milestoneOutcomeInputRef.current?.focus();
      return;
    }
    setMilestoneError(null);
    setSaving(true);
    try {
      const result = await veonClient.createMilestone(selectedProjectId, {
        title: milestoneTitle.trim(),
        target_outcome: milestoneOutcome.trim(),
      });
      if (!acceptChange(result.snapshot)) return;
      setMilestoneTitle('');
      setMilestoneOutcome('');
      setCreateForm(null);
      onToast('success', '里程碑已添加');
    } catch (err) {
      onToast('error', `添加里程碑失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const createWorkItem = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || saving) return;
    if (!workItemTitle.trim()) {
      setWorkItemError({ field: 'title', message: '请填写工单标题（必填）。' });
      workItemTitleInputRef.current?.focus();
      return;
    }
    if (!workItemOutcome.trim()) {
      setWorkItemError({
        field: 'outcome',
        message: '目标结果为必填项，请填写可验收的结果说明后再添加。',
      });
      workItemOutcomeInputRef.current?.focus();
      return;
    }
    setWorkItemError(null);
    setSaving(true);
    const request: CreateWorkItemRequest = {
      title: workItemTitle.trim(),
      target_outcome: workItemOutcome.trim(),
      acceptance_criteria: [],
      ...(workItemMilestoneId ? { milestone_id: workItemMilestoneId } : {}),
      owner_user_id: workItemOwner || undefined,
      due_date: workItemDue || undefined,
      uncertainty: 'medium',
      effort_estimate: undefined,
      depends_on_work_item_ids: [],
    };
    try {
      const result = await veonClient.createWorkItem(selectedProjectId, request);
      if (!acceptChange(result.snapshot)) return;
      setWorkItemTitle('');
      setWorkItemOutcome('');
      setWorkItemMilestoneId('');
      setWorkItemOwner('');
      setWorkItemDue('');
      setCreateForm(null);
      onToast('success', '功能工单已添加');
    } catch (err) {
      onToast('error', `添加工单失败：${String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateWorkItem = async (workItemId: string, request: UpdateWorkItemRequest) => {
    if (!selectedProjectId) return;
    setSaving(true);
    try {
      const result = await veonClient.updateWorkItem(selectedProjectId, workItemId, request);
      if (!acceptChange(result.snapshot)) return;
      if (request.status && !request.title) {
        onToast('success', `工单状态已更新为「${WORK_ITEM_STATUS_LABEL[request.status]}」`);
      } else {
        onToast('success', '工单已更新');
      }
    } catch (err) {
      const latest = request.expected_work_item && visit.active && await refreshSnapshot();
      const saved = latest && latest.work_items.find((item) => item.id === workItemId);
      if (saved && request.status && !request.title && !request.manual_signoff && saved.status === request.status &&
        (request.status !== 'blocked' || saved.blocked_reason === request.blocked_reason)) {
        onToast('info', `已核对，工单当前为「${WORK_ITEM_STATUS_LABEL[saved.status]}」`);
        return;
      }
      if (latest && String(err).includes('工单已更新')) {
        onToast('info', '工单已更新，请核对改动。');
      } else if (visit.active) {
        onToast('error', `更新工单失败：${err instanceof Error ? err.message : String(err)}`);
      }
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const handleWorkEvidence = async (
    draft: WorkEvidenceDraft, request?: WorkEvidenceRequest,
  ): Promise<WorkEvidenceResult> => {
    if (!selectedProjectId || !visit.active) return 'unknown';
    const workItemId = draft.base.id;
    let conflict = false;
    setSaving(true);
    try {
      if (request) {
        try {
          const result = 'signoff' in request
            ? await veonClient.updateWorkItem(selectedProjectId, workItemId, request.signoff)
            : await veonClient.addWorkItemEvidence(selectedProjectId, workItemId, request.evidence);
          if (!acceptChange(result.snapshot)) return 'recorded';
          const accepted = result.snapshot.work_items.some((w) => w.id === workItemId && w.status === 'verified');
          onToast('success', 'signoff' in request ? '已记录人工验收，工单已通过验收'
            : accepted ? '已补充证据，工单已验收'
            : access.review ? '已添加验收证据，可以确认验收' : '已添加证据，等待验收人确认');
          return 'recorded';
        } catch (error) {
          // A rejected write and a lost response both need a fresh read before another append.
          if (!visit.active) return 'unknown';
          conflict = String(error).includes('工单已更新');
        }
      }
      const latest = await refreshSnapshot();
      const saved = latest?.work_items.find((item) => item.id === workItemId);
      if (!saved) return 'unknown';
      if (hasNewWorkEvidence(saved, draft, currentUserId)) {
        onToast('info', '已核对，已有相同的验收记录，无需重复提交。');
        return 'recorded';
      }
      onToast('info', conflict ? '工单已更新，请核对改动。' : '未查到本次记录，已保留填写内容。');
      return 'review';
    } finally {
      setSaving(false);
    }
  };

  const handleRollbackPatch = async (patchId: string) => {
    if (!selectedProjectId || rollingBackPatchId || latestPatch?.id !== patchId || confirmRollback !== patchId) return;
    setRollingBackPatchId(patchId);
    try {
      const result = await veonClient.rollbackRoadmapPatch(selectedProjectId, patchId);
      if (!acceptChange(result.snapshot)) return;
      onToast('success', '已回滚路线图变更，关联群聊已保留');
      void onRefreshRooms().catch(() => onToast('error', '群聊列表刷新失败，请重试'));
    } catch (err) {
      onToast('error', `回滚补丁失败：${String(err)}`);
    } finally {
      setConfirmRollback(null);
      setRollingBackPatchId(null);
    }
  };

  const openWorkItemRoom = async (workItemId: string) => {
    if (!selectedProjectId || pendingRooms.includes(workItemId)) return;
    const screen = visit.screen;
    markRoomPending(workItemId, true);
    try {
      let failure: unknown;
      const created = await veonClient.createWorkItemRoom(selectedProjectId, workItemId)
        .catch((error) => { failure = error; return undefined; });
      if (!visit.active) return;
      const latest = await refreshSnapshot();
      if (!visit.active) return;
      const current = latest?.work_items.find((w) => w.id === workItemId);
      const result = await resolveTaskRoom(current, created, (id) => veonClient.getRoomSnapshot(id));
      if (!visit.active) return;
      if (!result.snapshot) {
        if (created || current?.task_room_id) void onRefreshRooms().catch(() => undefined);
        if (screen === visit.screen) {
          onToast('error', failure && !connectionError(failure) ? linkError(failure) : result.error);
        }
        return;
      }
      if (screen !== visit.screen) {
        onRoomSnapshot(result.snapshot);
        return;
      }
      onOpenRoom(result.snapshot.room.id, result.snapshot);
      onToast('success', created ? '已打开任务群' : '已核对，已打开任务群');
    } finally {
      markRoomPending(workItemId, false);
    }
  };

  const handleLinkWorkItemRoom = async (workItemId: string, roomId: string) => {
    const item = snapshot?.work_items.find((w) => w.id === workItemId);
    const source = rooms.find((r) => r.id === roomId);
    if (!selectedProjectId || !snapshot || !item || !source || pendingRooms.includes(workItemId) || item.status === 'cancelled') return false;
    const expected = await link.review({
      room: source, fromProject: source.project_id ? projectNameById[source.project_id] : undefined,
      fromTask: source.work_item_id ? workItemById[source.work_item_id] : undefined,
      toProject: snapshot.project, toTask: item, replacedRoom: rooms.find((r) => r.id === item.task_room_id)?.title,
    });
    if (!expected || !visit.active) return false;
    markRoomPending(workItemId, true);
    try {
      const room = await veonClient.linkWorkItemRoom(selectedProjectId, workItemId, {
        room_id: roomId, expected_link: expected,
      });
      if (!visit.active) return true;
      onRoomSnapshot(room);
      const latest = await refreshSnapshot();
      if (!visit.active) return true;
      if (item.task_room_id) void onRefreshRooms().catch(() => onToast('error', '任务群已关联，群聊列表刷新失败。'));
      if (latest?.work_items.find((w) => w.id === workItemId)?.task_room_id === roomId) {
        onToast('success', `已将群聊「${room.room.title}」关联到工单`);
      } else if (latest) {
        onToast('info', '任务群关联又有变化，请查看最新工单。');
      }
      return true;
    } catch (err) {
      if (!visit.active) return false;
      const [latest, current] = await Promise.all([refreshSnapshot(), onRefreshRooms().catch(() => [])]);
      if (!visit.active) return false;
      if (latest?.work_items.find((w) => w.id === workItemId)?.task_room_id === roomId &&
        current.some((r) => r.id === roomId && r.work_item_id === workItemId && r.project_id === selectedProjectId)) {
        onToast('info', '已核对，任务群已关联。');
        return true;
      }
      onToast('error', `未确认任务群关联：${linkError(err)}`);
      return false;
    } finally {
      markRoomPending(workItemId, false);
    }
  };

  const handleUnlinkWorkItemRoom = async (workItemId: string) => {
    const item = snapshot?.work_items.find((w) => w.id === workItemId);
    if (!selectedProjectId || !snapshot || !item?.task_room_id || pendingRooms.includes(workItemId)) return;
    const room = {
      id: item.task_room_id, title: rooms.find((r) => r.id === item.task_room_id)?.title ?? '已关联任务群',
      project_id: selectedProjectId, work_item_id: workItemId,
    };
    const confirmed = await link.review({
      room, fromTask: item.title, fromProject: snapshot.project.name, toProject: snapshot.project,
    });
    if (!confirmed || !visit.active) return;
    markRoomPending(workItemId, true);
    try {
      const result = await veonClient.unlinkWorkItemRoom(selectedProjectId, workItemId, roomUnlinkReview(room));
      if (!acceptChange(result.snapshot)) return;
      onToast('info', '已取消工单的任务群关联');
      void onRefreshRooms().catch(() => onToast('error', '任务群关联已解除，群聊列表刷新失败。'));
    } catch (err) {
      if (!visit.active) return;
      const [latest, current] = await Promise.all([refreshSnapshot(), onRefreshRooms().catch(() => null)]);
      if (!visit.active) return;
      if (latest?.work_items.find((w) => w.id === workItemId)?.task_room_id === null &&
        current && !current.some((r) => r.id === room.id && r.work_item_id === workItemId)) {
        onToast('info', '已核对，当前工单未关联任务群。');
      } else {
        onToast('error', `未确认解除任务群关联：${linkError(err)}`);
      }
    } finally {
      markRoomPending(workItemId, false);
    }
  };

  const handleLinkExistingRoomToProject = async (event: FormEvent) => {
    event.preventDefault();
    const source = linkableRooms.find((r) => r.id === selectedRoomToLink);
    if (!selectedProjectId || !snapshot || !source || linkingRoom) return;
    const expected = await link.review({
      room: source, fromProject: source.project_id ? projectNameById[source.project_id] : undefined,
      toProject: snapshot.project,
    });
    if (!expected || !visit.active) return;
    setLinkingRoom(true);
    try {
      const room = await onLinkProjectRoom(selectedProjectId, selectedRoomToLink, expected);
      if (!visit.active) return;
      setSelectedRoomToLink('');
      await refreshSnapshot(selectedProjectId);
      onToast('success', `已将已有群聊「${room.room.title}」关联到当前项目`);
    } catch (err) {
      if (!visit.active) return;
      refreshLinks();
      onToast('error', `关联群聊失败：${linkError(err)}`);
    } finally {
      setLinkingRoom(false);
    }
  };

  const handleUnlinkRoomFromProject = async (room: RoomSummary) => {
    if (!selectedProjectId || !snapshot || linkingRoom) return;
    const confirmed = await link.review({
      room, fromProject: snapshot.project.name, fromTask: room.work_item_id ? workItemById[room.work_item_id] : undefined,
    });
    if (!confirmed || !visit.active) return;
    setLinkingRoom(true);
    try {
      await onUnlinkProjectRoom(selectedProjectId, room.id, roomUnlinkReview(room));
      if (!visit.active) return;
      await refreshSnapshot(selectedProjectId);
      onToast('info', '已取消群聊与当前项目的关联');
    } catch (err) {
      if (!visit.active) return;
      refreshLinks();
      onToast('error', `取消关联失败：${linkError(err)}`);
    } finally {
      setLinkingRoom(false);
    }
  };

  return (
    <div className="project-workspace">
      <aside className="project-list-pane" aria-label="项目列表">
        <div className="pane-heading">
          <div>
            <h2>项目</h2>
          </div>
          <button
            className="icon-btn"
            type="button"
            disabled={saving || snapshotLoading || isListLoading || settings}
            onClick={() => void loadProjects()}
            title="刷新项目"
            aria-label="刷新项目"
          >
            <RefreshCw size={16} className={isListLoading ? 'spin' : ''} />
          </button>
        </div>

        {projects.length > 0 && (
          <button className="btn btn-ghost btn-sm project-new" type="button"
            aria-expanded={showProjectForm} onClick={() => setShowProjectForm((open) => !open)}>
            {showProjectForm ? '收起' : <><Plus size={15} />新建项目</>}
          </button>
        )}
        {(showProjectForm || (!isListLoading && projects.length === 0)) && (
          <form className="project-create-form" onSubmit={(event) => void createProject(event)}>
            <input
              autoFocus={showProjectForm}
              ref={projectNameInputRef}
              className={projectError ? 'is-invalid' : ''}
              value={projectName}
              onChange={(event) => {
                setProjectName(event.target.value);
                if (projectError) setProjectError(null);
              }}
              placeholder="项目名称（必填）"
              aria-label="项目名称"
              aria-required="true"
              aria-invalid={Boolean(projectError)}
            />
            <input
              value={repository}
              onChange={(event) => setRepository(event.target.value)}
              placeholder="仓库标识（可选）"
              aria-label="仓库标识"
            />
            {projectError && (
              <div className="form-error-hint compact" role="alert">
                <AlertCircle size={13} />
                <span>{projectError}</span>
              </div>
            )}
            <button className="btn btn-primary btn-sm" type="submit" disabled={saving}>
              创建项目
            </button>
          </form>
        )}

        <div className="project-list">
          {projects.map((project) => {
            const roomCount = rooms.filter((room) => room.project_id === project.id).length;
            return (
              <button
                key={project.id}
                type="button"
                className={`project-list-item${project.id === selectedProjectId ? ' active' : ''}`}
                disabled={saving || linkingRoom || !!rollingBackPatchId}
                onClick={() => { if (selectedProjectId === project.id) showView('overview'); else onSelectProjectId(project.id); }}
              >
                <FolderKanban size={16} />
                <span>
                  <strong>{project.name}</strong>
                  <small>
                    {projectStatuses[project.status] ?? '进行中'}
                    {roomCount > 0 ? ` · ${roomCount} 个群聊` : ''}
                  </small>
                </span>
              </button>
            );
          })}
          {projects.length === 0 && isListLoading && (
            <div className="project-list-loading">
              <RefreshCw size={13} className="spin" />
              <span>正在加载项目列表...</span>
            </div>
          )}
          {projects.length === 0 && !isListLoading && (
            <div className="empty-list">还没有项目，可在上方新建。</div>
          )}
        </div>
      </aside>

      <main ref={main} key={selectedProjectId} className="project-main">
        {(isListLoading || snapshotLoading) && !snapshot ? (
          <div className="empty-state">
            <RefreshCw size={26} className="spin" />
            <h3>正在加载项目</h3>
            <p>正在同步项目路线图、工单与关联群聊。</p>
          </div>
        ) : settings && snapshot && access.owner ? (
          <ProjectSettings key={snapshot.project.id} snapshot={snapshot} saving={saving}
            canComplete={progress.total > 0 && progress.verified === progress.total}
            onBusy={setSaving} onClose={() => setSettings(false)}
            onSaved={(next, message) => {
              if (!acceptChange(next)) return;
              onToast('success', message);
            }} />
        ) : snapshot ? (
          <>
            <header className="project-header">
              <div>
                <h1>{snapshot.project.name}</h1>
                <p className="project-facts">
                  <span>{projectStatuses[snapshot.project.status] ?? '进行中'}</span>
                  {ownerName && <span>负责人 {ownerName}</span>}
                  {snapshot.project.due_date && (
                    <span className={!access.locked && snapshot.project.due_date < today ? 'overdue' : ''}>
                      {snapshot.project.due_date} 截止
                    </span>
                  )}
                  {access.locked ? <span>只读</span> : !access.owner && access.role && <span>{projectRoles[access.role]}</span>}
                </p>
              </div>
              <div className="project-controls">
                <button type="button" className="icon-btn" title="刷新项目详情" aria-label="刷新项目详情"
                  disabled={saving || snapshotLoading || linkingRoom || !!rollingBackPatchId}
                  onClick={() => void Promise.all([refreshSnapshot(), onRefreshRooms()])
                    .catch(() => onToast('error', '刷新群聊失败，请重试'))}>
                  <RefreshCw size={15} className={snapshotLoading ? 'spin' : ''} />
                </button>
                {access.owner && (
                  <button type="button" className="icon-btn" aria-label="项目设置" title="项目设置"
                    disabled={saving || snapshotLoading || linkingRoom || !!rollingBackPatchId}
                    onClick={() => { setSettings(true); if (main.current) main.current.scrollTop = 0; }}>
                    <Settings2 size={17} />
                  </button>
                )}
              </div>
            </header>

            <nav className="project-tabs" aria-label="项目工作区">
              {(Object.keys(views) as View[]).map((view) => (
                <button key={view} type="button" className={activeView === view ? 'active' : ''}
                  aria-pressed={activeView === view} onClick={() => showView(view)}>
                  {views[view]}
                </button>
              ))}
            </nav>

            {activeView === 'overview' ? (
              <>
                {snapshot.project.goal && <p className="project-goal">{snapshot.project.goal}</p>}
                {progress.total > 0 ? (
                  <section className="project-progress-grid" aria-label="项目进度">
                    <ProgressCard
                      label="执行完成度"
                      done={progress.executed}
                      total={progress.total}
                      tone="blue"
                    />
                    <ProgressCard
                      label="验收完成度"
                      done={progress.verified}
                      total={progress.total}
                      tone="green"
                    />
                  </section>
                ) : null}
                {queue.length ? (
                  <NextActions entries={queue} onOpen={(id) => showView('work', id)} onViewAll={() => showView('work')} />
                ) : (
                  <div className="empty-state compact">
                    <Flag size={24} />
                    <h3>还没有工单</h3>
                    {access.edit && <>
                    <p>{access.manage ? '创建第一张工单，或从已确认的决策更新路线图。' : '创建第一张工单开始协作。'}</p>
                    <button type="button" className="btn btn-primary btn-sm"
                      onClick={() => { showView('work'); setCreateForm('work'); }}>
                      <Plus size={14} /> 新建工单
                    </button>
                    </>}
                  </div>
                )}
              </>
            ) : activeView === 'roadmap' ? (
                <section className="project-section">
                  <div className="section-heading">
                    <h2>里程碑 <small>{snapshot.milestones.length}</small></h2>
                    {access.edit && <button type="button" className="btn btn-sm btn-secondary"
                      aria-expanded={createForm === 'milestone'}
                      onClick={() => setCreateForm(createForm === 'milestone' ? null : 'milestone')}>
                      {createForm === 'milestone' ? '收起' : <><Plus size={14} />新建里程碑</>}
                    </button>}
                  </div>
                  {access.edit && createForm === 'milestone' && (
                    <form
                      className="roadmap-create-form"
                      noValidate
                      onSubmit={(event) => void createMilestone(event)}
                    >
                      <div className="roadmap-create-fields">
                        <label className="form-field">
                          <span className="form-field-label">
                            里程碑标题 <span className="required-mark">*</span>
                          </span>
                          <input
                            autoFocus
                            ref={milestoneTitleInputRef}
                            className={milestoneError?.field === 'title' ? 'is-invalid' : ''}
                            value={milestoneTitle}
                            onChange={(event) => {
                              setMilestoneTitle(event.target.value);
                              if (milestoneError?.field === 'title') setMilestoneError(null);
                            }}
                            placeholder="例如：首版联调完成"
                            aria-label="里程碑标题"
                            aria-required="true"
                            aria-invalid={milestoneError?.field === 'title'}
                          />
                        </label>
                        <label className="form-field">
                          <span className="form-field-label">
                            目标结果 <span className="required-mark">*</span>
                            <span className="field-required-tag">必填</span>
                          </span>
                          <input
                            ref={milestoneOutcomeInputRef}
                            className={milestoneError?.field === 'outcome' ? 'is-invalid' : ''}
                            value={milestoneOutcome}
                            onChange={(event) => {
                              setMilestoneOutcome(event.target.value);
                              if (milestoneError?.field === 'outcome') setMilestoneError(null);
                            }}
                            placeholder="必填：描述该阶段可验收的交付结果"
                            aria-label="里程碑目标结果"
                            aria-required="true"
                            aria-invalid={milestoneError?.field === 'outcome'}
                          />
                        </label>
                        <button
                          className="btn btn-primary btn-sm roadmap-submit-btn"
                          type="submit"
                          disabled={saving}
                        >
                          <Plus size={14} /> 添加里程碑
                        </button>
                      </div>
                      {milestoneError && (
                        <div className="form-error-hint" role="alert">
                          <AlertCircle size={14} />
                          <span>{milestoneError.message}</span>
                        </div>
                      )}
                    </form>
                  )}

                  {!snapshot.milestones.length && !createForm && (
                    <p className="muted">还没有里程碑，工单也可以独立推进。</p>
                  )}
                  {snapshot.milestones.map((milestone) => {
                    const stats = workItemsByMilestone.get(milestone.id);
                    const execPct = stats ? progressPercent(stats.executed, stats.total) : 0;
                    const verifyPct = stats ? progressPercent(stats.verified, stats.total) : 0;
                    return (
                      <article className="roadmap-card" key={milestone.id}>
                        <div className="roadmap-card-head">
                          <strong>{milestone.title}</strong>
                          <span className="work-meta-badge milestone">
                            <Flag size={11} />
                            <span>{workItemCountLabel(stats)}</span>
                          </span>
                        </div>
                        <p>{milestone.target_outcome}</p>
                        {stats && stats.total > 0 && (
                          <div className="milestone-dual-bars">
                            <div className="milestone-bar-row">
                              <span>执行 {execPct}%</span>
                              <div className="progress-track blue">
                                <i style={{ width: `${execPct}%` }} />
                              </div>
                            </div>
                            <div className="milestone-bar-row">
                              <span>验收 {verifyPct}%</span>
                              <div className="progress-track green">
                                <i style={{ width: `${verifyPct}%` }} />
                              </div>
                            </div>
                          </div>
                        )}
                        {stats && stats.total > 0 && (
                          <details className="milestone-tasks">
                            <summary>{verifyPct === 100 ? '全部已验收' : `已验收 ${stats.verified}/${stats.total}`}</summary>
                            {queue.filter((e) => e.item.milestone_id === milestone.id).map((e) => (
                              <button type="button" className="btn btn-ghost btn-sm" key={e.item.id}
                                onClick={() => showView('work', e.item.id)}>
                                {e.item.title} · {e.reason || WORK_ITEM_STATUS_LABEL[e.item.status]}
                              </button>
                            ))}
                          </details>
                        )}
                      </article>
                    );
                  })}
                </section>
            ) : activeView === 'work' ? (
              <>
                <section className="project-section" hidden={!!opened}>
                  <div className="section-heading">
                    <h2>工单 <small>{workItemCountLabel(progress)}</small></h2>
                    {access.edit && <button type="button" className="btn btn-sm btn-secondary"
                      aria-expanded={createForm === 'work'}
                      onClick={() => setCreateForm(createForm === 'work' ? null : 'work')}>
                      {createForm === 'work' ? '收起' : <><Plus size={14} />新建工单</>}
                    </button>}
                  </div>
                  {access.edit && createForm === 'work' && (
                    <form
                      className="roadmap-create-form"
                      noValidate
                      onSubmit={(event) => void createWorkItem(event)}
                    >
                      <div className="roadmap-create-fields work-item-fields">
                        <label className="form-field">
                          <span className="form-field-label">
                            工单标题 <span className="required-mark">*</span>
                          </span>
                          <input
                            autoFocus
                            ref={workItemTitleInputRef}
                            className={workItemError?.field === 'title' ? 'is-invalid' : ''}
                            value={workItemTitle}
                            onChange={(event) => {
                              setWorkItemTitle(event.target.value);
                              if (workItemError?.field === 'title') setWorkItemError(null);
                            }}
                            placeholder="例如：支持群聊关联项目"
                            aria-label="工单标题"
                            aria-required="true"
                            aria-invalid={workItemError?.field === 'title'}
                          />
                        </label>
                        <label className="form-field">
                          <span className="form-field-label">
                            可验收目标结果 <span className="required-mark">*</span>
                            <span className="field-required-tag">必填</span>
                          </span>
                          <input
                            ref={workItemOutcomeInputRef}
                            className={workItemError?.field === 'outcome' ? 'is-invalid' : ''}
                            value={workItemOutcome}
                            onChange={(event) => {
                              setWorkItemOutcome(event.target.value);
                              if (workItemError?.field === 'outcome') setWorkItemError(null);
                            }}
                            placeholder="必填：明确完成标准或验收结果"
                            aria-label="工单目标结果"
                            aria-required="true"
                            aria-invalid={workItemError?.field === 'outcome'}
                          />
                        </label>
                        <label className="form-field work-item-milestone-field">
                          <span className="form-field-label">所属里程碑</span>
                          <select
                            value={workItemMilestoneId}
                            onChange={(event) => setWorkItemMilestoneId(event.target.value)}
                            aria-label="所属里程碑"
                          >
                            <option value="">未分配阶段</option>
                            {snapshot.milestones.map((milestone) => (
                              <option key={milestone.id} value={milestone.id}>
                                {milestone.title}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          className="btn btn-primary btn-sm roadmap-submit-btn"
                          type="submit"
                          disabled={saving}
                        >
                          <Plus size={14} /> 添加工单
                        </button>
                      </div>
                      <details className="milestone-tasks">
                        <summary>分配负责人和截止日期</summary>
                        <div className="work-editor-grid">
                          <label className="form-field">
                            <span className="form-field-label">工单负责人</span>
                            <select value={workItemOwner} onChange={(e) => setWorkItemOwner(e.target.value)}>
                              <option value="">未指派</option>
                              {snapshot.project.members.map((m) => (
                                <option key={m.user_id} value={m.user_id}>{m.display_name}</option>
                              ))}
                            </select>
                          </label>
                          <label className="form-field">
                            <span className="form-field-label">截止日期</span>
                            <input type="date" value={workItemDue} onChange={(e) => setWorkItemDue(e.target.value)} />
                          </label>
                        </div>
                      </details>
                      {workItemError && (
                        <div className="form-error-hint" role="alert">
                          <AlertCircle size={14} />
                          <span>{workItemError.message}</span>
                        </div>
                      )}
                    </form>
                  )}

                  {!snapshot.work_items.length && !createForm && (
                    <div className="section-empty-hint">{access.manage ? '新建工单，或从决策账本选择已确认的决策来更新路线图。' : '暂无工单'}</div>
                  )}
                  {queue.length > 0 && <WorkQueue entries={queue} onOpen={(id) => showView('work', id)} />}
                </section>
                {opened && (
                  <section className="work-detail">
                    <button type="button" className="btn btn-ghost btn-sm" autoFocus
                      onClick={() => showView('work')}><ArrowLeft size={14} /> 返回工单</button>
                    <WorkItemCard
                        key={opened.item.id}
                        item={opened.item}
                        access={access}
                        entry={opened}
                        members={snapshot.project.members}
                        onReviewRevision={(decision) => void openDecisionPatchReview(decision, opened.item.id)}
                        allWorkItems={snapshot.work_items}
                        milestones={snapshot.milestones}
                        rooms={[...linkedRooms, ...linkableRooms]}
                        projectNameById={projectNameById}
                        isEditing={editingWorkItemId === opened.item.id}
                        saving={saving}
                        roomBusy={pendingRooms.includes(opened.item.id)}
                        onToggleEdit={(open) => setEditingWorkItemId((current) =>
                          open ? opened.item.id : current === opened.item.id ? null : current)}
                        onUpdate={handleUpdateWorkItem}
                        onWorkEvidence={handleWorkEvidence}
                        onOpenOrCreateRoom={openWorkItemRoom}
                        onLinkExistingRoom={handleLinkWorkItemRoom}
                        onUnlinkRoom={handleUnlinkWorkItemRoom}
                        onOpenRoom={onOpenRoom}
                      />
                  </section>
                )}
              </>
            ) : activeView === 'rooms' ? (
                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <h2>关联群聊</h2>
                    </div>
                    <span className="muted">{linkedRooms.length} 个群聊</span>
                  </div>

                  {linkedRooms.length > 0 ? (
                    <div className="linked-room-list">
                      {linkedRooms.map((room) => {
                        const workItemTitle = room.work_item_id
                          ? workItemById[room.work_item_id] ?? null
                          : null;
                        return (
                          <div className="linked-room-card" key={room.id}>
                            <div className="linked-room-main">
                              <MessageSquare size={15} className="linked-room-icon" />
                              <div className="linked-room-info">
                                <strong>{room.title}</strong>
                                <div className="linked-room-tags">
                                  <span className="work-meta-badge">
                                    {workItemTitle ? `工单：${workItemTitle}` : '项目群聊'}
                                  </span>
                                  {room.state === 'archived' && (
                                    <span className="work-meta-badge unlinked">已归档</span>
                                  )}
                                </div>
                              </div>
                            </div>
                            <div className="linked-room-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => onOpenRoom(room.id)}
                              >
                                <ArrowUpRight size={13} />
                                <span>进入群聊</span>
                              </button>
                              {access.manage && <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                disabled={linkingRoom}
                                onClick={() => void handleUnlinkRoomFromProject(room)}
                                title="取消此群聊与当前项目的关联"
                              >
                                <Unlink size={13} />
                                <span>取消关联</span>
                              </button>}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="section-empty-hint">
                      {access.manage ? '可以关联已有群聊，或从工单新建任务群。' : '暂无你可访问的关联群聊。'}
                    </div>
                  )}

                  {access.manage && <form
                    className="inline-form room-link-form"
                    onSubmit={(event) => void handleLinkExistingRoomToProject(event)}
                  >
                    <select
                      value={selectedRoomToLink}
                      onChange={(event) => setSelectedRoomToLink(event.target.value)}
                      aria-label="选择已有群聊关联到当前项目"
                      disabled={linkableRooms.length === 0 || linkingRoom}
                    >
                      <option value="">
                        {linkableRooms.length === 0
                          ? rooms.length === 0
                            ? '暂无可关联的已有群聊'
                            : '所有已有群聊均已关联到当前项目'
                          : '选择已有群聊关联到当前项目...'}
                      </option>
                      {linkableRooms.map((room) => {
                        const otherProjectName = room.project_id
                          ? projectNameById[room.project_id] ?? '其他项目'
                          : null;
                        return (
                          <option key={room.id} value={room.id}>
                            {room.title}
                            {otherProjectName ? `（当前属：${otherProjectName}）` : ''}
                          </option>
                        );
                      })}
                    </select>
                    <button
                      className="btn btn-secondary btn-sm"
                      type="submit"
                      disabled={!linkableRooms.some((r) => r.id === selectedRoomToLink) || linkingRoom}
                    >
                      <Link2 size={14} /> 关联已有群聊
                    </button>
                  </form>}
                </section>
            ) : (
              <>
                <section className="project-section">
                  <div className="section-heading">
                    <div>
                      <h2>项目决策账本</h2>
                    </div>
                    <span className="muted">
                      {snapshot.decisions.length} 条
                    </span>
                  </div>
                  {snapshot.decisions.length === 0 ? (
                    <div className="empty-state compact">
                      <Sparkles size={24} />
                      <h3>还没有关联决策</h3>
                      <p>在关联群聊中拍板确认结构化决策后，会自动索引到此账本中。</p>
                    </div>
                  ) : (
                    <div className="patch-list">
                      {[...snapshot.decisions].reverse().map((dec) => {
                        const isEffective = dec.status === 'confirmed';
                        const sourceRoom = rooms.find((r) => r.id === dec.room_id);
                        return (
                          <article
                            className={`patch-card${dec.status === 'superseded' ? ' superseded' : ''}`}
                            key={dec.id}
                          >
                            <div className="patch-card-heading">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <strong>{dec.title || '结构化决策'}</strong>
                                <DecisionProgress decision={dec} />
                                {dec.evidences.length > 0 && (
                                  <span className="workflow-pill neutral">
                                    {dec.evidences.length} 项证据
                                  </span>
                                )}
                              </div>
                              <time>{formatDate(dec.created_at)}</time>
                            </div>
                            <p style={{ whiteSpace: 'pre-wrap' }}>{dec.content}</p>
                            <div className="patch-meta" style={{ alignItems: 'center' }}>
                              <span>
                                来源群：{sourceRoom?.title ?? '仅共享结论'}
                                {dec.rejected_options.length > 0
                                  ? ` · 否决 ${dec.rejected_options.length} 项`
                                  : ''}
                              </span>
                              <div style={{ display: 'flex', gap: 6 }}>
                                {sourceRoom && <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  onClick={() => onOpenRoom(dec.room_id)}
                                >
                                  <ArrowUpRight size={12} />
                                  <span>进入原群</span>
                                </button>}
                                {isEffective && access.manage && (
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    disabled={loadingPatchDecisionId === dec.id}
                                    onClick={() => void openDecisionPatchReview(dec)}
                                  >
                                    <Sparkles size={12} />
                                    <span>{loadingPatchDecisionId === dec.id ? '加载分工…' : '更新路线图'}</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>

                <details className="project-section milestone-tasks">
                  <summary>变更与回滚记录 · {snapshot.patches.length}</summary>
                  {snapshot.patches.length === 0 ? (
                    <div className="empty-state compact">
                      <FileDiff size={24} />
                      <h3>还没有应用过路线图补丁</h3>
                      <p>点击上方任意生效决策的「更新路线图」，审阅变更后再应用。</p>
                    </div>
                  ) : (
                    <div className="patch-list">
                      {[...snapshot.patches].reverse().map((patch) => {
                        const sourceDec = snapshot.decisions.find(
                          (d) => d.id === patch.source_decision_id,
                        );
                        return (
                          <article
                            className={`patch-card${patch.rolled_back_at ? ' superseded' : ''}`}
                            key={patch.id}
                          >
                            <div className="patch-card-heading">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <strong>
                                  {sourceDec?.title || `决策 ${patch.source_decision_id.slice(0, 8)}`}
                                </strong>
                                {patch.rolled_back_at ? (
                                  <span className="workflow-pill amber">已回滚</span>
                                ) : (
                                  <span className="workflow-pill green">已生效</span>
                                )}
                              </div>
                              <time>{formatDate(patch.created_at)}</time>
                            </div>
                            <p>
                              {patch.ai_provenance?.diff_summary ??
                                `${patch.operations.length} 项路线图操作`}
                            </p>
                            <div className="patch-meta" style={{ alignItems: 'center' }}>
                              <span>
                                {patch.ai_provenance
                                  ? `${patch.ai_provenance.synthesizer} · 置信度 ${Math.round(patch.ai_provenance.confidence * 100)}%`
                                  : '人工提交'}{' '}
                                · {patch.operations.length} 项操作
                              </span>
                              {access.manage && latestPatch?.id === patch.id && confirmRollback !== patch.id && (
                                <button type="button" className="btn btn-secondary btn-sm"
                                  onClick={() => setConfirmRollback(patch.id)}>
                                  <RotateCcw size={12} /> 回滚
                                </button>
                              )}
                            </div>
                            {access.manage && latestPatch?.id === patch.id && confirmRollback === patch.id && (
                              <div className="patch-meta" role="group" aria-label="确认回滚">
                                <span>撤销这 {patch.operations.length} 项变更？新建工单会移除，群聊会保留。</span>
                                <button type="button" className="btn btn-secondary btn-sm"
                                  disabled={!!rollingBackPatchId} onClick={() => setConfirmRollback(null)}>取消</button>
                                <button type="button" className="btn btn-danger btn-sm"
                                  disabled={!!rollingBackPatchId} onClick={() => void handleRollbackPatch(patch.id)}>
                                  {rollingBackPatchId ? '回滚中…' : '确认回滚'}
                                </button>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </details>
              </>
            )}
          </>
        ) : projects.length === 0 ? (
          <div className="empty-state">
            <FolderKanban size={30} />
            <h3>还没有项目</h3>
            <p>从左侧创建项目后，即可关联已有群聊、规划里程碑与功能工单。</p>
          </div>
        ) : (
          <div className="empty-state">
            <FolderKanban size={30} />
            <h3>{selectedProjectId ? '项目暂时无法加载' : '选择一个项目'}</h3>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadProjects()}>刷新项目列表</button>
          </div>
        )}
      </main>

      {link.dialog}
      {access.manage && patchReview && snapshot && snapshot.project.id === selectedProjectId && (
        <RoadmapPatchModal
          decision={patchReview.decision}
          workItemId={patchReview.workItemId}
          roomId={patchReview.decision.room_id}
          localAgentId={patchReview.localAgentId}
          contractOnly={patchReview.contractOnly}
          projectSnapshot={snapshot}
          onApplied={acceptChange}
          onToast={onToast}
          onClose={() => setPatchReview(null)}
        />
      )}
    </div>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

function workItemCountLabel(counts?: ProgressCounts) {
  if (!counts || (!counts.total && !counts.cancelled)) return '暂无工单';
  if (!counts.total) return `全部 ${counts.cancelled} 项工单已取消`;
  return counts.cancelled
    ? `${counts.total} 项计入进度 · ${counts.cancelled} 项已取消`
    : `${counts.total} 项工单`;
}

function ProgressCard({
  label,
  done,
  total,
  tone,
}: {
  label: string;
  done: number;
  total: number;
  tone: 'blue' | 'green';
}) {
  const value = progressPercent(done, total);
  return (
    <div className="progress-card">
      <div>
        <span>{label} · {done}/{total}</span>
        <strong>{value}%</strong>
      </div>
      <div className={`progress-track ${tone}`}>
        <i style={{ width: `${value}%` }} />
      </div>
    </div>
  );
}
