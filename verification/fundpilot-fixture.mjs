import { createServer } from "node:http";
import { once } from "node:events";

// Exercise the accessible controls in the Codegen recordings with synthetic data.
const admin = "/dashboard/admin/funding";
const library = "/dashboard/funding/library";
const html = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const json = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");

function field(key, label, value, type = "text", id = "") {
  return '<label>' + html(label) + '<input id="' + id + '" name="' + key + '" type="' + type +
    '" value="' + html(value) + '"></label>';
}

function choice(key, label, value, options, id = "") {
  return '<label>' + html(label) + '<select id="' + id + '" name="' + key + '">' +
    options.map((entry) => {
      const [id, name, operatorId] = Array.isArray(entry) ? entry : [entry, entry];
      return '<option value="' + html(id) + '" ' + (operatorId ? 'data-operator-id="' + operatorId + '" ' : "") +
        (String(id) === String(value ?? "") ? "selected" : "") + ">" + html(name) + "</option>";
    }).join("") + "</select></label>";
}

const work = (id) => admin + "/rounds/" + id + "/conditions";
const operatorPath = (id) => admin + "/operators/" + id + "/edit";
const saveButton = '<button type="submit">Zapisz szkic</button>';
const handleForm = String.raw`
const form=document.querySelector('form[data-write]');
if(form){
 form.addEventListener('submit',async e=>{
   e.preventDefault();
   const payload=Object.fromEntries(new FormData(form));
   const custom=globalThis.readDetails?.()||{};
   const response=await fetch('/api/'+form.dataset.write,{method:'POST',
       headers:{'content-type':'application/json'},body:JSON.stringify({...payload,...custom})});
   if(!response.ok || response.status===204)return;
   const result=await response.json();
   if(result.redirect) location.href=result.redirect;
 });
}
`;
const choose = (form, label) => form.querySelector('select[name="' + label + '"]');

export async function serveFundPilot({ listen = "127.0.0.1" } = {}) {
  const state = {
    requests: [], writes: [], operators: [], projects: [], rounds: [],
    operatorFailure: false, projectFailure: false, opaqueOperatorPagination: false, loseOperatorResponse: false,
    loseRoundResponse: false, expire: false, expandRound: false, firstVersionModal: false,
    firstVersionOpens: 0, duplicateFirstVersionAction: false, duplicateEditorAction: false,
    unmarkedFirstVersionOverlay: false,
    hideOperatorEdit: false, showProjectCreateControl: false,
    shareProjectFiles: false, projectResponse: "resource", hideProjectOwner: false, projectOwnerSurface: null,
  };
  let nextId = 700;
  const newId = () => String(++nextId);
  const operatorOptions = () => [["", "Wybierz"], ...state.operators.map((row) => [row.id, row.name])];
  const projectOptions = () => [["", "Wybierz"], ...state.projects.map((p) =>
    [p.id, p.name, state.hideProjectOwner ? undefined : p.operatorId])];
  const availableFiles = (round) => state.shareProjectFiles && round.values.programId ?
    state.rounds.filter((other) => other.operatorId === round.operatorId &&
      other.values.programId === round.values.programId).flatMap(({ files }) => files) : round.files;
  const variant = (row, index) => {
    const fieldset = (name, label, entries) => choice(name, label, row[name], ["", ...entries]);
    return '<fieldset data-variant' + (row.targetId ? ' data-variant-id="' + html(row.targetId) + '"' : "") +
      '><legend>Wariant ' + (index + 1) + '</legend>' +
      fieldset("service", "Rodzaj usługi", [["training", "Szkolenia"], ["counselling", "Doradztwo"], "__new"]) +
      fieldset("applicant", "Kategoria wnioskodawcy", ["enterprise", "employer_non_jsfp", "employer_jsfp"]) +
      fieldset("companySize", "Wielkość podmiotu", ["mikro", "male", "srednie", "duze"]) +
      field("rate", "Poziom dofinansowania", row.rate, "number") +
      fieldset("contribution", "Wkład własny", ["monetary", "salary"]) +
      field("companyCap", "Limit kwotowy", row.companyCap, "number") +
      field("personCap", "Limit na osobę", row.personCap, "number") +
      '<input name="notes" placeholder="Notatka, np. warunek stawki" value="' + html(row.notes) + '"></fieldset>';
  };
  const doc = (round, row, index) => {
    const id = (name) => "doc-" + name + "-" + round.id + "-" + index;
    const fieldset = (name, label, options, key = name) => choice(name, label, row[name], ["", ...options], id(key));
    const input = (name, label, key = name) => field(name, label, row[name], "text", id(key));
    const fileOptions = availableFiles(round).map((file) => [file.id, file.name]);
    return '<fieldset data-document-row' + (row.targetId ? ' data-document-id="' + html(row.targetId) + '"' : "") + '>' +
      input("label", "Nazwa dokumentu") + input("purpose", "Cel dokumentu") +
      fieldset("requirement", "Wymagalność", ["required", "conditional", "informational"]) +
      fieldset("signature", "Podpis", ["not_required", "required_file", "external_operator"]) +
      fieldset("mode", "Tryb", ["operator_template", "without_operator_template"]) +
      input("condition", "Kiedy dokument jest wymagany") + input("stage", "Etap dostarczenia") +
      fieldset("responsibility", "Odpowiedzialność", ["client", "fundpilot", "shared"]) +
      input("evidence", "Oczekiwany dokument lub dowód") + input("sourceUrl", "Adres źródła", "source") +
      input("description", "Pochodzenie źródła", "source-description") + input("version", "Wersja dokumentu") +
      fieldset("originalFile", "Oryginał", fileOptions, "original") +
      fieldset("sourceFile", "Źródło wymagania", fileOptions, "source-file") + "</fieldset>";
  };
  function geo(role, label, previous) {
    return '<div class="geo" data-role="' + role + '">' +
      field("geo-" + role, label, "") +
      '<div class="chips">' + previous.map(({ name, code }) =>
        '<span class="chip"><button type="button" aria-label="Usuń ' + html(name) +
        ' (' + code + ')">' + html(name) + ' (' + code + ')</button></span>').join("") +
      '</div><div role="listbox"></div></div>';
  }
  function roundPage(round, docs) {
    const values = round.values;
    const save = round.locked ? saveButton.replace("<button ", "<button disabled ") : saveButton;
    if (docs) {
      return '<section role="region" aria-label="Dokumenty"><h1>Dokumenty</h1>' +
        field("filter", "Szukaj pliku", "", "search") +
        choice("show", "Pokaż", "all", ["all", "original", "prepared", "unfinished"]) +
        '<label>Wybierz pliki operatora<input aria-label="Wybierz pliki operatora" type="file" accept=".pdf,.docx"></label>' +
        '<span id="queue"></span><button id="upload">Wyślij kolejkę</button>' +
        (availableFiles(round).length ? availableFiles(round).map((f) =>
          '<p data-file-id="' + f.id + '">' + html(f.name) + "</p>").join("") : "<p>Brak plików</p>") +
        '<form data-write="docs/' + round.id + '"><section id="docs">' +
        round.docs.map((row, i) => doc(round, row, i)).join("") +
        '</section><button type="button" id="add-doc">Dodaj dokument</button>' + save + '</form></section>' +
        '<script>const blank=' + json(doc(round, {}, 9999)) + String.raw`;
document.querySelector('#add-doc').onclick=()=>{
 const docs=document.querySelector('#docs');
 docs.insertAdjacentHTML('beforeend',blank.replaceAll('-9999','-'+docs.children.length));
};
globalThis.readDetails=()=>({rows:[...document.querySelectorAll('[data-document-row]')]
 .map(row=>({...Object.fromEntries([...row.querySelectorAll('input,select')].map(e=>[e.name,e.value])),
   targetId:row.dataset.documentId}))});
const picker=document.querySelector('input[type=file]');
picker.onchange=()=>{
 const file=picker.files[0];
 document.querySelector('#queue').innerHTML='<label>Cel '+file.name+'<select id="purpose"><option></option><option>form</option><option>regulations</option><option>instructions</option><option>other</option></select></label>'+
 '<label>Pola '+file.name+'<select id="has-fields"><option></option><option>true</option><option>false</option></select></label>';
};
document.querySelector('#upload').onclick=async()=>{
 const file=picker.files[0];
 const response=await fetch('/api/upload/` + round.id + String.raw`',{method:'POST',
   headers:{'content-type':'application/json'},
   body:JSON.stringify({name:file.name,bytes:Array.from(new Uint8Array(await file.arrayBuffer())),
     purpose:document.querySelector('#purpose').value,hasFields:document.querySelector('#has-fields').value})});
 if(response.ok) location.reload();
};
</script>`;
    }
    const dates = [["startDate", "Data rozpoczęcia naboru", "date"], ["endDate", "Data zakończenia naboru", "date"],
      ["startAt", "Dokładny początek z godziną (opcjonalnie)", "datetime-local"],
      ["endAt", "Dokładna godzina operatora (opcjonalnie)", "datetime-local"]];
    return '<h1>' + html(round.name) + '</h1><a href="' + work(round.id) + '?tab=documents">Dokumenty</a>' +
      '<section role="region" aria-label="Dane i warunki"><form data-write="conditions/' + round.id + '">' +
      field("name", "Nazwa robocza naboru", round.name) + choice("operatorId", "Operator", round.operatorId, operatorOptions()) +
      choice("programId", "Istniejący program", values.programId, projectOptions()) +
      choice("officialState", "Numer oficjalny", values.officialState ?? (round.official ? "provided" : "unknown"),
        ["provided", "unknown", "not_issued", "not_in_announcement"]) +
      field("official", "Oficjalny identyfikator", round.official) +
      field("program", "Program lub projekt", values.program) + field("programCode", "Kod programu (opcjonalnie)", values.programCode) +
      choice("operatorStatus", "Status u operatora", values.operatorStatus, ["", "upcoming", "active", "closed"]) +
      choice("closing", "Sposób zakończenia naboru", values.closing, ["", "dated", "until_allocation", "no_deadline"]) +
      dates.map(([name, label, type]) => field(name, label, values[name], type)).join("") +
      choice("aidBasis", "Podstawa pomocy", values.aidBasis, ["", "de_minimis", "gber_training", "mixed", "other"]) +
      [["announcementUrl", "Adres oficjalnego naboru"], ["eligible", "Kwalifikujące się podmioty"],
        ["aidConditions", "Warunki pomocy i wsparcia"], ["application", "Instrukcja składania wniosku"]]
        .map(([key, label]) => field(key, label, values[key])).join("") +
      geo("OBEJMUJE", "Obszar kwalifikowalności", round.geo.OBEJMUJE) +
      geo("WYKLUCZA", "Wykluczone obszary", round.geo.WYKLUCZA) +
      '<div id="variants">' + round.variants.map(variant).join("") + '</div>' +
      '<button type="button" id="add-variant">Dodaj wariant</button>' + save + '</form></section>' +
      '<script>const variant=' + json(variant({}, 9998)) + String.raw`;
document.querySelector('#add-variant').onclick=()=>{
 const variants=document.querySelector('#variants');
 variants.insertAdjacentHTML('beforeend',variant.replace('Wariant 9999','Wariant '+(variants.children.length+1)));
};
for(const group of document.querySelectorAll('.geo')){
 group.querySelector('input').oninput=e=>{
  const choices=[['Zgorzelecki','0225'],['Lubuskie','08'],['Podkarpackie','18'],['Other name','18']];
  group.querySelector('[role=listbox]').replaceChildren(...choices.map(([name,code])=>{
   const b=document.createElement('button');
   b.type='button';
   b.textContent=name+' ('+code+')';
   b.onclick=()=>{
    e.target.value='';
    group.querySelector('[role=listbox]').replaceChildren();
    const chip=document.createElement('button');
    chip.type='button';
    chip.textContent=name+' ('+code+')';
    chip.ariaLabel='Usuń '+chip.textContent;
    group.querySelector('.chips').append(chip);
   };
   return b;
  }));
 };
}
globalThis.readDetails=()=>{
 const geo=Object.fromEntries([...document.querySelectorAll('.geo')].map(group=>[group.dataset.role,
  [...group.querySelectorAll('.chips button')].map(chip=>{
    const [,name,code]=chip.textContent.match(/^(.*?) \((.*?)\)$/);
    return {name,code};
  })]));
 const variants=[...document.querySelectorAll('[data-variant]')].map(row=>
    ({...Object.fromEntries([...row.querySelectorAll('input,select')].map(el=>[el.name,el.value])),
      targetId:row.dataset.variantId}));
 return {geo,variants};
};
</script>`;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    state.requests.push([req.method, url.pathname]);
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "text/html;charset=utf-8" });
      res.end('<!doctype html><meta charset="utf-8"><main>' + body + "</main><script>" + handleForm + "</script>");
    };
    if (state.expire && url.pathname.startsWith("/dashboard")) {
      res.writeHead(302, { location: "/login" });
      return res.end();
    }
    if (req.method === "POST") {
      const parts = [];
      for await (const part of req) parts.push(part);
      const data = JSON.parse(Buffer.concat(parts).toString());
      const [, , action, id] = url.pathname.split("/");
      state.writes.push({ action, id, data });
      let redirect;
      if (action === "operator") {
        const existing = id && state.operators.find((operator) => operator.id === id);
        const operator = existing ? Object.assign(existing, data) : { ...data, id: newId() };
        if (!existing) state.operators.push(operator);
        if (state.loseOperatorResponse) {
          state.loseOperatorResponse = false;
          res.writeHead(503).end();
          return;
        }
        redirect = operatorPath(operator.id);
      } else if (action === "project") {
        if (state.projectResponse === "rejected") return res.writeHead(422).end();
        const project = { ...data, id: newId() };
        state.projects.push(project);
        redirect = library + "?programId=" + project.id;
        if (state.afterProjectCreate) {
          await state.afterProjectCreate();
          return;
        }
        if (state.projectResponse === "opaque") return res.writeHead(204).end();
        if (state.projectResponse === "unknown") return res.writeHead(503).end();
        if (state.projectResponse === "location" || state.projectResponse === "resource") {
          return res.writeHead(201, { "content-type": "application/json", location: redirect })
            .end(JSON.stringify(state.projectResponse === "resource" ? project : {}));
        }
      } else if (action === "round") {
        const round = { ...data, id: newId(), values: {}, files: [], docs: [], variants: [],
          geo: { OBEJMUJE: [], WYKLUCZA: [] } };
        state.rounds.push(round);
        if (state.loseRoundResponse) {
          state.loseRoundResponse = false;
          return res.writeHead(503).end();
        }
        redirect = work(round.id);
      } else {
        const round = state.rounds.find((r) => r.id === id);
        if (!round) return send("Missing", 404);
        if (action === "conditions") {
          const { variants, geo, ...values } = data;
          Object.assign(round.values, values);
          round.name = values.name ?? round.name;
          round.official = values.official;
          round.geo = geo;
          round.variants = variants;
          redirect = work(id);
        } else if (action === "upload") {
          round.files.push({ id: newId(), ...data });
        } else if (action === "docs") {
          round.docs = data.rows;
          if (state.afterDocumentSave) {
            await state.afterDocumentSave();
            return;
          }
          redirect = work(id) + "?tab=documents";
        } else return send("Unexpected operation", 400);
      }
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ redirect }));
    }
    if (url.pathname === "/login") return send("<h1>Logowanie</h1>");
    if (url.pathname === admin && url.searchParams.get("view") === "institutions") {
      if (state.operatorFailure) return send("<h1>Service unavailable</h1>", 503);
      const offset = Number(url.searchParams.get("page") ?? 0);
      const rows = state.operators.slice(offset, offset + 1);
      const pagination = state.operators.length > 1 ?
        (offset + 1 < state.operators.length
          ? '<a href="' + admin + '?view=institutions&page=' + (offset + 1) + '">Następna strona</a>'
          : '<button disabled>Następna strona</button>') : "";
      // FundPilot uses aria-current="page" for global navigation and the
      // active Operatorzy tab, even when there is no list pagination.
      const navigation = '<nav aria-label="Główna nawigacja">' +
        '<a aria-current="page" href="/dashboard/admin/funding">Zarządzanie naborami</a></nav>' +
        '<div role="tablist"><button type="button" role="tab" aria-current="page">Operatorzy</button></div>';
      const opaquePagination = state.opaqueOperatorPagination
        ? '<nav aria-label="Paginacja"><button type="button" aria-current="page">1</button>' +
          '<button type="button">2</button></nav>' : "";
      return send(navigation + field("operator-search", "Szukaj operatorów") +
        (rows.length ? '<table><tbody>' + rows.map((r) => '<tr><td onclick="this.nextElementSibling.firstChild.hidden=false">' + html(r.name) +
          '</td><td><a ' + (state.hideOperatorEdit ? 'hidden ' : '') + 'href="' +
          operatorPath(r.id) + '">Edytuj operatora ' + html(r.name) + '</a></td></tr>').join("") +
          '</tbody></table>' + pagination : '<p>Brak operatorów</p>') + opaquePagination);
    }
    if (url.pathname === admin) {
      if (state.firstVersionModal) {
        const selected = state.rounds.find((r) => r.id === url.searchParams.get("roundId"));
        const list = state.rounds.map((r) =>
          '<button aria-label="Otwórz nabór ' + html(r.name) + '" onclick="location.href=\'' +
          admin + '?roundId=' + r.id + '\'">' + html(r.name) + '</button>').join("");
        const selectedActionName = selected?.versioned ? "Zmień warunki i źródła" : "Utwórz pierwszą wersję";
        const selectedActionUrl = selected?.versioned ? work(selected.id) : work(selected?.id) + "?firstVersion=1";
        const modal = selected ? '<div ' + (state.unmarkedFirstVersionOverlay ? "" :
          'role="dialog" aria-label="Szczegóły naboru"') + '>' +
          '<h2>' + html(selected.name) + '</h2>' +
          (selected.versioned ? "" : '<p>Nie utworzono jeszcze pierwszej wersji.</p>') +
          '<button onclick="location.href=\'' + selectedActionUrl +
          '\'">' + selectedActionName + '</button></div>' : "";
        const hasDuplicate = selected?.versioned ? state.duplicateEditorAction : state.duplicateFirstVersionAction;
        const extraAction = selected && hasDuplicate ?
          '<button type="button" onclick="location.href=\'' + work("999") +
          '\'">' + selectedActionName + '</button>' : "";
        // A selected modal makes the catalogue inaccessible until roundId
        // is removed. This catches accidental restoration to the modal URL.
        const catalogue = '<div' + (selected ? ' aria-hidden="true"' : "") + '>' +
          field("round-search", "Szukaj naboru", "", "search") +
          (list || "<p>Brak naborów</p>") + '</div>';
        return send(catalogue + extraAction + modal);
      }
      return send(field("round-search", "Szukaj naboru", "", "search") + (state.rounds.length ?
        state.rounds.map((r) => state.expandRound ?
          '<button aria-controls="panel-' + r.id + '" onclick="this.nextElementSibling.hidden=false">' +
          'Otwórz nabór ' + html(r.name) + '</button><div hidden id="panel-' + r.id + '">' +
          '<a href="' + operatorPath(r.operatorId) + '">Operator</a><button onclick="location.href=\'' +
          work(r.id) + '\'">Zmień warunki i źródła</button></div>' :
          '<button data-operator-id="' + r.operatorId + '" data-round-id="' + r.id +
          '" aria-label="Otwórz nabór ' + html(r.name) + '">' + html(r.name) + '</button>').join("") :
        "<p>Brak naborów</p>"));
    }
    if (url.pathname === admin + "/operators/new" || /\/operators\/\d+\/edit$/u.test(url.pathname)) {
      const editing = state.operators.find((o) => operatorPath(o.id) === url.pathname);
      if (!editing && url.pathname !== admin + "/operators/new") return send("Missing", 404);
      return send('<form data-write="operator' + (editing ? "/" + editing.id : "") + '">' +
        field("name", "Nazwa operatora", editing?.name) +
        field("website", "Strona WWW", editing?.website) + field("email", "Email", editing?.email) +
        field("phone", "Telefon", editing?.phone) + '<button>Zapisz operatora</button></form>');
    }
    const projectRead = url.pathname.match(/^\/api\/funding\/programs\/(\d+)$/u);
    if (projectRead) {
      const project = state.projects.find(({ id }) => id === projectRead[1]);
      if (!project) return send("Missing", 404);
      return res.writeHead(200, { "content-type": "application/json", "set-cookie": "fixture=unrelated-response-cookie" })
        .end(JSON.stringify({ data: {
          id: project.id, operatorId: state.jsonProjectOwner ?? project.operatorId, notes: "private unrelated response text",
        } }));
    }
    if (url.pathname === library) {
      if (state.projectFailure) return send("Service unavailable", 503);
      const selected = state.projects.find((project) => project.id === url.searchParams.get("programId"));
      const evidence = selected?.verifiedOperatorId ?
        '<a href="' + operatorPath(selected.verifiedOperatorId) + '">Potwierdzony operator</a>' : "";
      let serverData = "";
      if (selected && state.projectOwnerSurface?.includes("json")) {
        const path = "/api/funding/programs/" + selected.id + "?fixture-signed-query=unrelated-query-token";
        serverData += '<script>setTimeout(() => { void fetch(' + json(path) + ') }, ' +
          Number(state.projectReadDelay ?? 0) + ')</script>';
      }
      if (state.tryProjectWriteDuringRead) {
        serverData += '<script>fetch("/api/project", {method:"POST", body:"{}"}).catch(() => {})</script>';
      }
      if (selected && state.projectOwnerSurface?.includes("flight")) {
        const model = state.inspectFormDefaults ? { createForm: { program: { id: selected.id, operatorId: selected.operatorId } } } :
          { program: { id: selected.id, operatorId: selected.operatorId } };
        const stream = "a:" + JSON.stringify(["$", "$L1", null, model]) + "\n";
        serverData += '<script>self.__next_f=self.__next_f||[]</script><script>self.__next_f.push(' +
          json([1, stream.slice(0, 29)]) + ')</script><script>self.__next_f.push(' + json([1, stream.slice(29)]) + ')</script>';
      }
      const ownerChoice = choice("operatorId", "Operator finansujący", state.showProjectCreateControl ? "140" : "", operatorOptions());
      return send('<section aria-label="Projekt operatora">' +
        choice("library-project", "Projekt operatora", url.searchParams.get("programId"), projectOptions()) + evidence +
        '<button onclick="this.nextElementSibling.hidden=false">Dodaj projekt operatora</button>' +
        '<form ' + (state.showProjectCreateControl ? "" : "hidden ") + 'data-write="project">' +
        (state.showProjectCreateControl ? ownerChoice.replace("<select ", "<select disabled ") : ownerChoice) +
        field("name", "Nazwa projektu operatora") + '<button>Dodaj projekt</button></form></section>' + serverData);
    }
    if (url.pathname === admin + "/rounds/new") {
      return send('<form data-write="round">' + choice("operatorId", "Operator", "", operatorOptions()) +
        field("name", "Nazwa robocza naboru") + field("official", "Numer oficjalny (opcjonalnie)") +
        '<button>Utwórz szkic i uzupełnij dane</button></form>');
    }
    const round = state.rounds.find((r) => work(r.id) === url.pathname);
    if (round) {
      if (url.searchParams.get("firstVersion") === "1") state.firstVersionOpens++;
      return send(roundPage(round, url.searchParams.get("tab") === "documents"));
    }
    return send("<h1>Strona nie znaleziona</h1>", 404);
  });
  server.listen(0, listen);
  await once(server, "listening");
  const port = server.address().port;
  return { state, port, origin: "http://127.0.0.1:" + port, close: () => server.close() };
}
