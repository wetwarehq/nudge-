export type Todo = {
  id: string;
  identifier: string;
  title: string;
  url: string;
  dueDate?: string;
  place?: { lat: number; lng: number; radiusM?: number };
  dependsOn: string[];
  done: boolean;
  blocked?: boolean;
};

export type Dag = {
  todos: Todo[];
  warnings: string[];
};

export function buildDag(input: Todo[]): Dag {
  const byId = new Map(input.map((todo) => [todo.id, { ...todo, dependsOn: [...todo.dependsOn] }]));
  const warnings: string[] = [];

  for (const todo of byId.values()) {
    todo.dependsOn = todo.dependsOn.filter((dependency) => {
      if (byId.has(dependency) || dependency.startsWith("external:")) return true;
      warnings.push(`unknown_dependency:${todo.identifier}:${dependency}`);
      return false;
    });
  }

  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cyclic = new Set<string>();
  let nextIndex = 0;
  const connect = (id: string): void => {
    indices.set(id, nextIndex);
    lowLinks.set(id, nextIndex);
    nextIndex += 1;
    stack.push(id);
    onStack.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dependency)) continue;
      if (!indices.has(dependency)) {
        connect(dependency);
        lowLinks.set(id, Math.min(lowLinks.get(id)!, lowLinks.get(dependency)!));
      } else if (onStack.has(dependency)) {
        lowLinks.set(id, Math.min(lowLinks.get(id)!, indices.get(dependency)!));
      }
    }
    if (lowLinks.get(id) !== indices.get(id)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== id);
    if (component.length > 1 || byId.get(id)?.dependsOn.includes(id)) {
      for (const componentId of component) cyclic.add(componentId);
    }
  };
  for (const id of byId.keys()) {
    if (!indices.has(id)) connect(id);
  }

  if (cyclic.size > 0) {
    for (const id of cyclic) {
      const todo = byId.get(id);
      if (todo) todo.blocked = true;
    }
    warnings.push(`dependency_cycle:${[...cyclic].sort().join(",")}`);
  }
  return { todos: [...byId.values()], warnings };
}

export function readySet(todos: Todo[]): Todo[] {
  const open = new Set(todos.filter((todo) => !todo.done).map((todo) => todo.id));
  return todos.filter(
    (todo) =>
      !todo.done &&
      !todo.blocked &&
      todo.dependsOn.every((dependency) => !dependency.startsWith("external:") && !open.has(dependency)),
  );
}
