"""Cấu hình nhóm dùng chung giữa driver và bộ đối soát."""
CONFIG_FIELDS = ('topic_id', 'easy_count', 'medium_count', 'hard_count', 'duration_seconds')
DEFAULT_CONFIG = dict(topic_id=None, easy_count=10, medium_count=10, hard_count=10, duration_seconds=1200)


def db_id(value):
    """Đọc ID int64 dạng chuỗi theo giao thức."""
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal() or len(value) > 19:
        raise ValueError('Invalid ID')
    number = int(value)
    if not 0 < number <= 2**63 - 1 or str(number) != value:
        raise ValueError('Invalid ID')
    return number


def validate_config(config):
    """Kiểm config phòng/luyện theo giới hạn NET, trước khi mở kết nối."""
    if not isinstance(config, dict) or config.keys() != set(CONFIG_FIELDS):
        raise ValueError('Invalid config')
    if config['topic_id'] is not None:
        db_id(config['topic_id'])
    counts = [config[key] for key in CONFIG_FIELDS[1:4]]
    duration = config['duration_seconds']
    if (any(type(count) is not int or not 0 <= count <= 100 for count in counts)
            or not 1 <= sum(counts) <= 100 or type(duration) is not int or not 60 <= duration <= 7200):
        raise ValueError('Invalid config limits')
    return config


def validate_groups(profile, account_count):
    """Mỗi nhóm EXAM là một phòng, nhóm PRACTICE gồm các lượt cá nhân."""
    if not isinstance(profile, dict) or profile.keys() != {'groups'}:
        raise ValueError('Invalid profile')
    groups = profile['groups']
    if not isinstance(groups, list) or not groups or not 1 <= account_count <= 50:
        raise ValueError('Invalid groups')
    for group in groups:
        if (not isinstance(group, dict) or group.keys() != {'kind', 'bots', 'config'}
                or group['kind'] not in ('EXAM', 'PRACTICE') or type(group['bots']) is not int
                or not 1 <= group['bots'] <= 50):
            raise ValueError('Invalid group')
        validate_config(group['config'])
    if sum(group['bots'] for group in groups) != account_count:
        raise ValueError('Profile count differs from accounts')
    return groups
