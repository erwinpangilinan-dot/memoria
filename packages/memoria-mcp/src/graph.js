function getCategory(vaultPath) {
  if (!vaultPath) return 'General';
  if (vaultPath.startsWith('Facts/')) return 'Facts';
  if (vaultPath.startsWith('Episodes/')) return 'Episodes';
  if (vaultPath.startsWith('Entities/')) return 'Entities';
  if (vaultPath.startsWith('Memory/Daily/')) return 'Daily';
  if (vaultPath.startsWith('Zettels/') || vaultPath.startsWith('References/')) return 'Zettels';
  return 'General';
}

export function buildGraph(db, options = {}) {
  const { category, type, query, start_date, end_date, min_weight = 1, limit = 500 } = options;

  let memorySql = 'SELECT id, type, content, importance, vault_path, created_at FROM memories';
  const memoryParams = [];
  const memoryConditions = [];

  if (type) {
    memoryConditions.push('type = ?');
    memoryParams.push(type);
  }
  if (query) {
    memoryConditions.push('content LIKE ?');
    memoryParams.push(`%${query}%`);
  }
  if (start_date) {
    memoryConditions.push('created_at >= ?');
    memoryParams.push(start_date);
  }
  if (end_date) {
    memoryConditions.push('created_at <= ?');
    memoryParams.push(end_date);
  }

  if (memoryConditions.length > 0) {
    memorySql += ' WHERE ' + memoryConditions.join(' AND ');
  }
  memorySql += ' ORDER BY created_at DESC LIMIT ?';
  memoryParams.push(limit);

  const memories = db.prepare(memorySql).all(...memoryParams);
  const memoryIds = new Set(memories.map((m) => m.id));

  const entities = db.prepare('SELECT id, name, created_at FROM entities ORDER BY name').all();

  const links = db
    .prepare(
      `SELECT me.memory_id, me.entity_id, e.name AS entity_name
       FROM memory_entities me
       JOIN entities e ON e.id = me.entity_id`
    )
    .all()
    .filter((l) => memoryIds.size === 0 || memoryIds.has(l.memory_id));

  // Compute degree centrality (valency)
  const valencyMap = new Map();
  for (const l of links) {
    valencyMap.set(l.entity_id, (valencyMap.get(l.entity_id) || 0) + 1);
    valencyMap.set(l.memory_id, (valencyMap.get(l.memory_id) || 0) + 1);
  }

  const now = Date.now();
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  let nodes = [
    ...entities
      .filter((e) => valencyMap.has(e.id))
      .map((e) => ({
        id: e.id,
        kind: 'entity',
        label: e.name,
        type: 'entity',
        category: 'Entity',
        importance: 'medium',
        valency: valencyMap.get(e.id) || 0,
        needs_consolidation: false,
        created_at: e.created_at,
      })),
    ...memories.map((m) => {
      const cat = getCategory(m.vault_path);
      const ageMs = now - new Date(m.created_at).getTime();
      const needsConsolidation = m.type === 'episodic' && ageMs > SEVEN_DAYS_MS;

      return {
        id: m.id,
        kind: 'memory',
        label: m.content.length > 60 ? m.content.slice(0, 57) + '...' : m.content,
        content: m.content,
        type: m.type,
        importance: m.importance || 'medium',
        vault_path: m.vault_path,
        category: cat,
        valency: valencyMap.get(m.id) || 0,
        needs_consolidation: needsConsolidation,
        created_at: m.created_at,
      };
    }),
  ];

  if (category) {
    nodes = nodes.filter((n) => n.category.toLowerCase() === category.toLowerCase());
  }

  const validNodeIds = new Set(nodes.map((n) => n.id));

  const edges = [];
  for (const l of links) {
    if (validNodeIds.has(l.entity_id) && validNodeIds.has(l.memory_id)) {
      edges.push({
        id: `${l.entity_id}->${l.memory_id}`,
        source: l.entity_id,
        target: l.memory_id,
        from: l.entity_id,
        to: l.memory_id,
        kind: 'link',
        label: l.entity_name,
        weight: 1,
      });
    }
  }

  const cooccurrence = new Map();
  for (const memoryId of new Set(links.map((l) => l.memory_id))) {
    const entityIds = links.filter((l) => l.memory_id === memoryId).map((l) => l.entity_id);
    for (let i = 0; i < entityIds.length; i++) {
      for (let j = i + 1; j < entityIds.length; j++) {
        const key = [entityIds[i], entityIds[j]].sort().join('|');
        cooccurrence.set(key, (cooccurrence.get(key) || 0) + 1);
      }
    }
  }

  for (const [key, weight] of cooccurrence) {
    if (weight < min_weight) continue;
    const [a, b] = key.split('|');
    if (validNodeIds.has(a) && validNodeIds.has(b)) {
      edges.push({
        id: `co:${a}-${b}`,
        source: a,
        target: b,
        from: a,
        to: b,
        kind: 'cooccurrence',
        weight,
        label: `${weight} shared memories`,
      });
    }
  }

  // Label Propagation Community Clustering
  const clusterMap = new Map();
  for (const node of nodes) {
    clusterMap.set(node.id, node.id);
  }

  // Iterate label propagation rounds
  for (let round = 0; round < 3; round++) {
    for (const edge of edges) {
      const cSource = clusterMap.get(edge.from);
      const cTarget = clusterMap.get(edge.to);
      if (cSource && cTarget && cSource !== cTarget) {
        const minCluster = cSource < cTarget ? cSource : cTarget;
        clusterMap.set(edge.from, minCluster);
        clusterMap.set(edge.to, minCluster);
      }
    }
  }

  // Assign cluster_id and cluster_color
  const clusterIdSet = new Set(clusterMap.values());
  const clusterIndexMap = new Map(Array.from(clusterIdSet).map((cid, idx) => [cid, idx + 1]));

  for (const node of nodes) {
    const rawCluster = clusterMap.get(node.id) || node.id;
    node.cluster_id = clusterIndexMap.get(rawCluster) || 1;
  }

  const categories = Array.from(new Set(nodes.map((n) => n.category)));
  const consolidation_warnings_count = nodes.filter((n) => n.needs_consolidation).length;

  return {
    node_count: nodes.length,
    edge_count: edges.length,
    cluster_count: clusterIdSet.size,
    consolidation_warnings_count,
    categories,
    nodes,
    edges,
  };
}


