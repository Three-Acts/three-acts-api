insert into public.agency_documents(id,version,document) values('agency',1,'{
  "people":[{"id":"owner","name":"owner","email":"owner@example.test"},
    {"id":"editor","name":"editor","email":"editor@example.test","sessionVersion":"ok"}],
  "team":[{"personId":"owner","role":"owner"}],
  "workspaces":[{"key":"one","slug":"one","name":"One",
    "projects":[{"key":"group","name":"Group"}],
    "members":[{"personId":"editor","role":"editor","access":{"projects":["group"],"sites":["blog"]}}],
    "sites":[{"name":"Main","slug":"main","projectKey":"group"},{"name":"Blog","slug":"blog"},{"name":"Hidden","slug":"hidden"}]},
    {"key":"two","slug":"two","name":"Two","members":[],"sites":[{"name":"Main","slug":"main"}]}]
}');
